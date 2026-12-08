import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { EventEmitter } from 'node:events';
import fs from 'node:fs';
import http from 'node:http';
import type { AddressInfo } from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { after, before, describe, it } from 'node:test';
import express from 'express';

/**
 * File hand-off: a box file streamed into the store in chunks (the box's scripts run for real in bash), resumed after a
 * dropped connection, sha256 checked, attached to a Release only in the Workspace's own repos, and a Session or box
 * that can't be closed while an upload runs. The HTTP routes run against a stand-in Fleet.
 */
const tmp = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'shephrd-handoff-')));
process.env.SHEPHRD_DATA_DIR = path.join(tmp, 'data');
const { config } = await import('../config.ts');
config.dataDir = process.env.SHEPHRD_DATA_DIR;
const store = await import('./store.ts');
const { handoffRouter } = await import('./routes.ts');
const { uploadFromBox } = await import('./from-box.ts');
const { attachReleaseAsset } = await import('./release.ts');
const { httpLoopback } = await import('../cloud/calls.ts');
const { FakeProvider } = await import('../cloud/provider.ts');
const { CloudBoxes } = await import('../cloud/lifecycle.ts');
const { closeSession } = await import('../workspace-agent/sessions.ts');
// @ts-expect-error plain .mjs
const { uploadFile } = await import('../../../plugins/claude-code/mcp/upload-client.mjs');

after(() => fs.rmSync(tmp, { recursive: true, force: true }));

const sha = (b: Buffer) => createHash('sha256').update(b).digest('hex');
const home = process.env.HOME!;
const bigFile = path.join(home, 'release', 'Shephrd-0.2.1.zip');
fs.mkdirSync(path.dirname(bigFile), { recursive: true });
const payload = Buffer.from(Array.from({ length: 10_000 }, (_, i) => (i * 31 + 7) % 251));
fs.writeFileSync(bigFile, payload);

const orch = { id: 'w1:t2', name: 'Release', level: 'project', workspaceId: 'w1', leadPaneId: 'w1:p2', agents: [{ paneId: 'w1:p2' }], session: { requestId: 'req_abc', cloud: { box: 'box-1' } } };
const wsTab = { id: 'w1:t1', name: 'Workspace agent', level: 'workspace', workspaceId: 'w1', leadPaneId: 'w1:p1', agents: [{ paneId: 'w1:p1' }] };
const workspaces = [{ id: 'w1', root: path.join(tmp, 'root'), orchestrators: [wsTab, orch] }];
const fleet = Object.assign(new EventEmitter(), {
  orchestratorOf: (pane: string) => workspaces.flatMap((w) => w.orchestrators).find((o) => o.agents.some((a) => a.paneId === pane)),
  workspaceOf: (o: { id: string }) => workspaces.find((w) => w.orchestrators.some((x) => x.id === o.id)),
});

/** A box whose scripts run in a real bash; `onRead` can fail or hold a read exec. */
class BashBox extends FakeProvider {
  reads: string[] = [];
  onRead: (n: number) => Promise<void> | void = () => {};
  override async exec(boxId: string, script: string) {
    if (script.includes("tail -c +")) {
      this.reads.push(script);
      await this.onRead(this.reads.length);
    }
    const r = spawnSync('bash', ['-s'], { input: script, encoding: 'utf8' });
    return { code: r.status ?? 1, stdout: r.stdout, stderr: r.stderr };
  }
}

let server: http.Server;
let port = 0;
const gh: string[][] = [];
before(async () => {
  const app = express();
  app.use('/api/mcp/uploads', express.json());
  app.use('/api/mcp/release-assets', express.json());
  app.use('/api/mcp', handoffRouter(fleet as never, { gh: async (args) => (gh.push(args), { code: 0, stdout: args[0] === 'release' && args[1] === 'view' ? JSON.stringify({ assets: [{ name: 'Shephrd-0.2.1.zip', url: 'https://example.test/a.zip' }] }) : 'v0.2.1', stderr: '' }) }));
  server = http.createServer(app);
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
  port = (server.address() as AddressInfo).port;
});
after(() => server.close());

const ctxFor = (provider: InstanceType<typeof BashBox>, pane = 'w1:p2') => ({ paneId: pane, boxId: 'box-1', provider, loopback: httpLoopback(() => port) });
const post = (route: string, body: unknown, pane = 'w1:p2') =>
  fetch(`http://127.0.0.1:${port}/api/mcp${route}`, { method: 'POST', headers: { 'content-type': 'application/json', 'x-shephrd-pane': pane }, body: JSON.stringify(body) }).then(async (r) => ({ status: r.status, body: (await r.json()) as Record<string, any> }));

describe('upload_artifact from a box', () => {
  it('streams in chunks, survives a dropped read, and files the bytes under artifacts/<requestId>/ with the right sha256', async () => {
    const box = new BashBox();
    box.onRead = (n) => {
      if (n === 2) throw new Error('connection dropped');
    };
    const out = await uploadFromBox({ path: bigFile, purpose: 'Mac zip' }, ctxFor(box), { chunkBytes: 3000, backoffMs: 1 });
    assert.equal(out.ok, true, JSON.stringify(out));
    const r = (out as { result: { id: string; path: string; sha256: string; size: number } }).result;
    assert.match(r.id, /^up-[0-9a-f]{16}$/);
    assert.equal(r.size, payload.length);
    assert.equal(r.sha256, sha(payload));
    assert.equal(r.path, path.join(tmp, 'data', 'artifacts', 'req_abc', r.id, 'Shephrd-0.2.1.zip'));
    assert.deepEqual(fs.readFileSync(r.path), payload);
    assert.equal(box.reads.length, 5, '4 chunks plus the one retried');
  });

  it('keeps the part when the box stays down, and the next call resumes at what was received', async () => {
    const other = path.join(home, 'release', 'resume.bin');
    fs.writeFileSync(other, payload);
    const box = new BashBox();
    box.onRead = (n) => {
      if (n >= 3) throw new Error('box unreachable');
    };
    const first = await uploadFromBox({ path: other }, ctxFor(box), { chunkBytes: 3000, attempts: 2, backoffMs: 1 });
    assert.equal(first.ok, false);
    assert.match((first as { error: string }).error, /stopped at 6000 of 10000 bytes.*resumes from 6000/s);
    const id = (store.findUpload as (s: string) => unknown) && fs.readdirSync(path.join(tmp, 'data', 'artifacts', 'req_abc')).find((f) => f.endsWith('.part'))!.replace('.part', '');
    assert.equal(fs.statSync(path.join(tmp, 'data', 'artifacts', 'req_abc', `${id}.part`)).size, 6000);

    const healthy = new BashBox();
    const second = await uploadFromBox({ path: other }, ctxFor(healthy), { chunkBytes: 3000 });
    assert.equal(second.ok, true, JSON.stringify(second));
    const r = (second as { result: { id: string; resumedFrom?: number; sha256: string } }).result;
    assert.equal(r.id, id, 'the same upload');
    assert.equal(r.resumedFrom, 6000);
    assert.equal(healthy.reads.length, 2, 'only the missing 4000 bytes were read');
    assert.equal(r.sha256, sha(payload));
  });

  it('refuses a file over the size cap and a folder', async () => {
    const box = new BashBox();
    const dir = path.join(home, 'release', 'folder');
    fs.mkdirSync(dir, { recursive: true });
    const folder = await uploadFromBox({ path: dir }, ctxFor(box));
    assert.equal(folder.ok, false);
    assert.match((folder as { error: string }).error, /folder/);
    assert.throws(() => store.openUpload({ requestId: 'req_abc', workspaceId: 'w1', orchestratorId: 'x', paneId: 'p', name: 'big.bin', size: store.MAX_UPLOAD_BYTES + 1, sha256: '0'.repeat(64) }), /over the 200 MB/);
  });
});

describe('sha256 check', () => {
  it('rejects bytes that do not match the declared hash, and keeps nothing', async () => {
    const open = await post('/uploads', { name: 'bad.zip', size: 4, sha256: sha(Buffer.from('good')) });
    assert.equal(open.status, 200);
    const chunk = await fetch(`http://127.0.0.1:${port}/api/mcp/uploads/${open.body.id}/chunk?offset=0`, { method: 'POST', headers: { 'content-type': 'application/octet-stream', 'x-shephrd-pane': 'w1:p2' }, body: Buffer.from('evil') });
    assert.equal(chunk.status, 200);
    const done = await post(`/uploads/${open.body.id}/complete`, {});
    assert.equal(done.status, 422);
    assert.match(done.body.error, /sha256 mismatch/);
    assert.equal(store.findUpload(open.body.id), null);
    assert.equal(fs.existsSync(path.join(tmp, 'data', 'artifacts', 'req_abc', open.body.id)), false);
  });

  it('a wrong offset is a 409 that says where to resume; another Session cannot touch the upload', async () => {
    const open = await post('/uploads', { name: 'x.bin', size: 10, sha256: sha(Buffer.alloc(10)) });
    const bad = await fetch(`http://127.0.0.1:${port}/api/mcp/uploads/${open.body.id}/chunk?offset=5`, { method: 'POST', headers: { 'content-type': 'application/octet-stream', 'x-shephrd-pane': 'w1:p2' }, body: Buffer.alloc(5) });
    assert.equal(bad.status, 409);
    assert.equal(((await bad.json()) as { received: number }).received, 0);
    const stranger = { ...orch, id: 'w1:t9', agents: [{ paneId: 'w1:p9' }], leadPaneId: 'w1:p9' };
    workspaces[0]!.orchestrators.push(stranger as never);
    assert.equal((await post(`/uploads/${open.body.id}/complete`, {}, 'w1:p9')).status, 404);
  });
});

describe('the plugin client (a local Session)', () => {
  it('resumes after a connection dropped mid-chunk: the chunk landed, the answer did not', async () => {
    let chunks = 0;
    const flaky: typeof fetch = async (url, init) => {
      const res = await fetch(url, init);
      if (String(url).includes('/chunk') && ++chunks === 2) throw new TypeError('socket hang up');
      return res;
    };
    const out = await uploadFile({ file: bigFile, purpose: 'x', base: `http://127.0.0.1:${port}/api/mcp`, pane: 'w1:p2', fetchFn: flaky, chunkBytes: 3000, backoffMs: 1 });
    assert.equal(out.sha256, sha(payload));
    assert.deepEqual(fs.readFileSync(out.path), payload);
  });
});

describe('attach_release_asset', () => {
  const repos = async () => new Set(['acme/app']);
  const done = async () => {
    const o = await post('/uploads', { name: 'Shephrd-0.2.1.zip', size: payload.length, sha256: sha(payload) });
    await fetch(`http://127.0.0.1:${port}/api/mcp/uploads/${o.body.id}/chunk?offset=${o.body.received}`, { method: 'POST', headers: { 'content-type': 'application/octet-stream', 'x-shephrd-pane': 'w1:p2' }, body: payload.subarray(o.body.received) });
    return (await post(`/uploads/${o.body.id}/complete`, {})).body.id as string;
  };

  it('uploads with the server gh to a repo of the Workspace, by tag or by release id', async () => {
    const id = await done();
    gh.length = 0;
    const byTag = await attachReleaseAsset({ workspaceId: 'w1', workspaceRoot: null, artifactId: id, repo: 'Acme/App', tag: 'v0.2.1' }, { gh: async (a) => (gh.push(a), { code: 0, stdout: '{"assets":[]}', stderr: '' }), repos });
    assert.equal(byTag.tag, 'v0.2.1');
    assert.deepEqual(gh[0]!.slice(0, 3), ['release', 'upload', 'v0.2.1']);
    assert.ok(gh[0]!.includes('--clobber') && gh[0]!.includes('Acme/App'));
    gh.length = 0;
    const byId = await attachReleaseAsset({ workspaceId: 'w1', workspaceRoot: null, artifactId: id, repo: 'acme/app', releaseId: 123 }, { gh: async (a) => (gh.push(a), { code: 0, stdout: a[0] === 'api' ? 'v0.2.1\n' : '{"assets":[]}', stderr: '' }), repos });
    assert.equal(byId.tag, 'v0.2.1');
    assert.deepEqual(gh[0], ['api', 'repos/acme/app/releases/123', '--jq', '.tag_name']);
  });

  it('refuses a repo outside the Workspace, over the route too, without running gh', async () => {
    const id = await done();
    let ran = 0;
    await assert.rejects(attachReleaseAsset({ workspaceId: 'w1', workspaceRoot: null, artifactId: id, repo: 'evil/other', tag: 'v1' }, { gh: async () => (ran++, { code: 0, stdout: '', stderr: '' }), repos }), /not one of this Workspace's repos/);
    assert.equal(ran, 0);
    await assert.rejects(attachReleaseAsset({ workspaceId: 'w1', workspaceRoot: null, artifactId: id, repo: 'acme/app', tag: '--repo=evil/x' }, { gh: async () => ({ code: 0, stdout: '', stderr: '' }), repos }), /not a valid release tag/);
    await assert.rejects(attachReleaseAsset({ workspaceId: 'w2', workspaceRoot: null, artifactId: id, repo: 'acme/app', tag: 'v1' }, { repos }), /no uploaded file/);
    gh.length = 0;
    const res = await post('/release-assets', { artifactId: id, repo: 'evil/other', tag: 'v1' });
    assert.equal(res.status, 403);
    assert.equal(gh.length, 0);
  });
});

describe('a Session and its box stay while an upload is in flight', () => {
  it('blocks closeSession and CloudBoxes.close until the upload is done, then lets them through', async () => {
    const file = path.join(home, 'release', 'slow.bin');
    fs.writeFileSync(file, payload);
    const box = new BashBox();
    box.boxes.set('box-1', { id: 'box-1', name: 'b', state: 'running', meta: { shephrd: '1', shephrd_instance: 'i1' } });
    let release!: () => void;
    const held = new Promise<void>((r) => (release = r));
    box.onRead = async (n) => {
      if (n === 2) await held;
    };
    const boxes = new CloudBoxes(box, { instanceId: 'i1' });
    const running = uploadFromBox({ path: file }, ctxFor(box), { chunkBytes: 3000 });
    await new Promise((r) => setTimeout(r, 300));
    assert.ok(store.inFlightFor({ boxId: 'box-1' }).length === 1);

    const closedBox = await boxes.close('box-1', 'acme/app', { discard: true });
    assert.equal(closedBox.closed, false);
    assert.match((closedBox as { reason: string }).reason, /uploading a file to Shephrd/);
    const closedSession = await closeSession(fleet as never, orch as never, { reason: 'delivered', discard: true });
    assert.equal(closedSession.closed, false);
    assert.match((closedSession as { reason: string }).reason, /uploading a file to Shephrd/);
    assert.equal(box.calls.some((c) => c.op === 'remove'), false, 'the box was not deleted');

    release();
    const out = await running;
    assert.equal(out.ok, true, JSON.stringify(out));
    assert.deepEqual(store.inFlightFor({ boxId: 'box-1' }), []);
    assert.deepEqual(await boxes.close('box-1', 'acme/app', { discard: true }), { closed: true, deleted: true });
  });

  it('an upload nobody has touched for a while stops counting, so a crashed uploader cannot pin a Session', async () => {
    const o = await post('/uploads', { name: 'stale.bin', size: 5, sha256: sha(Buffer.alloc(5)) });
    await fetch(`http://127.0.0.1:${port}/api/mcp/uploads/${o.body.id}/chunk?offset=0`, { method: 'POST', headers: { 'content-type': 'application/octet-stream', 'x-shephrd-pane': 'w1:p2' }, body: Buffer.alloc(2) });
    assert.deepEqual(store.inFlightFor({ orchestratorId: 'w1:t2' }), [o.body.id]);
    const realNow = Date.now;
    Date.now = () => realNow() + store.STALE_MS + 1000;
    try {
      assert.deepEqual(store.inFlightFor({ orchestratorId: 'w1:t2' }), []);
    } finally {
      Date.now = realNow;
    }
  });
});

describe('retention', () => {
  it('deletes finished uploads after 14 days and open parts after a day, and nothing else under artifacts/', () => {
    const wsDir = path.join(tmp, 'data', 'artifacts', 'w1', 'art-1');
    fs.mkdirSync(wsDir, { recursive: true });
    fs.writeFileSync(path.join(wsDir, 'index.html'), 'x');
    const finished = fs.readdirSync(path.join(tmp, 'data', 'artifacts', 'req_abc')).filter((f) => f.endsWith('.json'));
    assert.ok(finished.length > 0);
    store.sweepUploads(Date.now() + 13 * 24 * 3600_000);
    const done = fs.readdirSync(path.join(tmp, 'data', 'artifacts', 'req_abc')).filter((f) => f.endsWith('.json') && (JSON.parse(fs.readFileSync(path.join(tmp, 'data', 'artifacts', 'req_abc', f), 'utf8')) as { state: string }).state === 'done');
    assert.ok(done.length >= 2, 'finished uploads are kept at 13 days (open parts are already gone)');
    const removed = store.sweepUploads(Date.now() + 15 * 24 * 3600_000);
    assert.ok(removed >= 2);
    assert.deepEqual(fs.readdirSync(path.join(tmp, 'data', 'artifacts')).filter((d) => d.startsWith('req_')), []);
    assert.ok(fs.existsSync(path.join(wsDir, 'index.html')), 'the HTML artifact store is untouched');
  });
});
