import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { EventEmitter } from 'node:events';
import fs from 'node:fs';
import http from 'node:http';
import type { AddressInfo } from 'node:net';
import os from 'node:os';
import path from 'node:path';
import readline from 'node:readline';
import { DatabaseSync } from 'node:sqlite';
import { after, before, describe, it } from 'node:test';
import express from 'express';
import type { Artifact } from '@shephrd/shared';

/**
 * End to end, through the real pieces: the shephrd plugin's stdio MCP server (`publish_artifact`, as an agent calls it)
 * → the localhost API behind `http/guard.ts` → the artifact store → the page served with its CSP, then the same page and
 * list over the real LAN app with a paired device token. Only herdr is stood in (one Workspace, one Project pane).
 */
const tmp = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'shephrd-artifacts-e2e-')));
process.env.SHEPHRD_DATA_DIR = path.join(tmp, 'data');
process.env.SHEPHRD_ARTIFACT_TMP_ROOTS = '';
const { artifactRouter, ARTIFACT_CSP } = await import('./routes.ts');
const { localOnly } = await import('../http/guard.ts');
const { createLanApp } = await import('../lan/app.ts');
const { LanDevices } = await import('../lan/devices.ts');
const { Pairing } = await import('../lan/pairing.ts');

const repo = path.resolve(import.meta.dirname, '../../..');
const checkout = path.join(tmp, 'wt');
fs.mkdirSync(checkout, { recursive: true });
fs.writeFileSync(path.join(checkout, 'report.html'), '<!doctype html><html><head><title>E2E</title></head><body><h1>E2E report</h1></body></html>');

const project = { id: 'w1:t2', name: 'Artifacts', level: 'project', agents: [{ paneId: 'w1:p2' }], spawned: [], session: { path: checkout } };
const workspaces = [{ id: 'w1', root: repo, orchestrators: [project] }];
const fleet = Object.assign(new EventEmitter(), {
  state: { workspaces },
  herdrAgent: (pane: string) => (pane === 'w1:p2' ? { cwd: checkout } : undefined),
  orchestratorOf: (pane: string) => workspaces.flatMap((w) => w.orchestrators).find((o) => o.agents.some((a) => a.paneId === pane)),
  workspaceOf: () => workspaces[0],
});

type Reply = { status: number; text: string; headers: http.IncomingHttpHeaders };
function get(port: number, p: string, headers: Record<string, string> = {}): Promise<Reply> {
  return new Promise((resolve, reject) => {
    const req = http.request({ host: '127.0.0.1', port, path: p, headers: { host: `127.0.0.1:${port}`, ...headers } }, (res) => {
      let text = '';
      res.on('data', (c) => (text += c));
      res.on('end', () => resolve({ status: res.statusCode!, text, headers: res.headers }));
    });
    req.on('error', reject);
    req.end();
  });
}
function post(port: number, p: string, body: unknown): Promise<Reply> {
  return new Promise((resolve, reject) => {
    const data = JSON.stringify(body);
    const req = http.request(
      { host: '127.0.0.1', port, path: p, method: 'POST', headers: { host: `127.0.0.1:${port}`, 'content-type': 'application/json', 'content-length': Buffer.byteLength(data) } },
      (res) => {
        let text = '';
        res.on('data', (c) => (text += c));
        res.on('end', () => resolve({ status: res.statusCode!, text, headers: res.headers }));
      },
    );
    req.on('error', reject);
    req.end(data);
  });
}

/** One `tools/call` through the plugin's MCP server process, as Claude Code would make it. */
async function callPlugin(port: number, name: string, args: Record<string, unknown>): Promise<{ text: string; isError?: boolean }> {
  // The plugin turns into the cloud-box outbox client on `SHEPHRD_CLOUD=1`: a test run from a box, outside `npm test`'s
  // test-setup.ts, must not hand it that (or any other SHEPHRD_* of the box).
  const env = Object.fromEntries(Object.entries(process.env).filter(([k]) => !k.startsWith('SHEPHRD_')));
  const child = spawn(process.execPath, [path.join(repo, 'plugins/claude-code/mcp/shephrd-mcp.mjs')], {
    cwd: checkout,
    env: { ...env, SHEPHRD_PORT: String(port), HERDR_PANE_ID: 'w1:p2' },
    stdio: ['pipe', 'pipe', 'inherit'],
  });
  const lines = readline.createInterface({ input: child.stdout! });
  const replies = new Map<number, (v: any) => void>();
  lines.on('line', (l) => {
    const msg = JSON.parse(l);
    replies.get(msg.id)?.(msg);
  });
  const rpc = (id: number, method: string, params: unknown) =>
    new Promise<any>((resolve) => {
      replies.set(id, resolve);
      child.stdin!.write(JSON.stringify({ jsonrpc: '2.0', id, method, params }) + '\n');
    });
  await rpc(1, 'initialize', { protocolVersion: '2025-06-18', capabilities: {}, clientInfo: { name: 'test', version: '0' } });
  const listed = await rpc(2, 'tools/list', {});
  assert.ok(listed.result.tools.some((t: { name: string }) => t.name === 'publish_artifact'), 'the plugin lists publish_artifact');
  const out = await rpc(3, 'tools/call', { name, arguments: args });
  child.stdin!.end();
  child.kill();
  return { text: out.result.content[0].text, isError: out.result.isError };
}

describe('artifacts end to end', () => {
  let local: http.Server;
  let lanServer: http.Server;
  let localPort = 0;
  let lanPort = 0;
  const pairing = new Pairing();

  before(async () => {
    const api = express.Router();
    api.use('/mcp/artifacts', express.json({ limit: '26mb' }));
    api.use(artifactRouter(fleet as never));
    const app = express();
    app.use(localOnly);
    app.use('/api', api);
    local = http.createServer(app);
    await new Promise<void>((r) => local.listen(0, '127.0.0.1', r));
    localPort = (local.address() as AddressInfo).port;

    const lan = createLanApp({ api, devices: new LanDevices(new DatabaseSync(':memory:')), pairing, host: () => '127.0.0.1' });
    lanServer = http.createServer(lan.app);
    await new Promise<void>((r) => lanServer.listen(0, '127.0.0.1', r));
    lanPort = (lanServer.address() as AddressInfo).port;
  });
  after(() => {
    local.close();
    lanServer.close();
    fs.rmSync(tmp, { recursive: true, force: true });
  });

  let artifact: Artifact;

  it('an agent publishes through the plugin, and the Mac serves it sandboxed', async () => {
    const out = await callPlugin(localPort, 'publish_artifact', { title: 'E2E report', path: 'report.html', kind: 'report' });
    assert.ok(!out.isError, out.text);
    const reply = JSON.parse(out.text);
    assert.match(reply.id, /^art-[0-9a-f]{12}$/);

    const list = JSON.parse((await get(localPort, '/api/artifacts?workspace=w1')).text) as Artifact[];
    artifact = list.find((a) => a.id === reply.id)!;
    assert.equal(artifact.ownerName, 'Artifacts');
    assert.equal(artifact.orchestratorId, 'w1:t2');

    const page = await get(localPort, artifact.path);
    assert.equal(page.status, 200);
    assert.equal(page.headers['content-security-policy'], ARTIFACT_CSP);
    assert.match(page.text, /<h1>E2E report<\/h1>/);

    // The worktree goes away; the artifact doesn't.
    fs.rmSync(checkout, { recursive: true, force: true });
    assert.equal((await get(localPort, artifact.path)).status, 200);
  });

  it('a page cannot reach the API: its requests carry Origin null and the guard refuses them', async () => {
    // What a sandboxed (opaque-origin) page's fetch would send, had the CSP not blocked it first.
    assert.equal((await get(localPort, '/api/artifacts?workspace=w1', { origin: 'null' })).status, 403);
    assert.equal((await post(localPort, '/api/mcp/artifacts', { title: 'x', content: 'y' })).status, 403, 'writes need X-Shephrd');
  });

  it('the phone lists and views it with its token, and nothing without one', async () => {
    const { code } = pairing.start();
    const paired = await post(lanPort, '/lan/pair', { code, deviceName: 'test phone' });
    assert.equal(paired.status, 200);
    const token = JSON.parse(paired.text).token as string;
    const auth = { authorization: `Bearer ${token}` };

    assert.equal((await get(lanPort, artifact.path)).status, 401);
    assert.equal((await get(lanPort, '/api/artifacts?workspace=w1')).status, 401);

    const list = JSON.parse((await get(lanPort, '/api/artifacts?workspace=w1', auth)).text) as Artifact[];
    assert.ok(list.some((a) => a.id === artifact.id));
    const page = await get(lanPort, artifact.path, auth);
    assert.equal(page.status, 200);
    assert.equal(page.headers['content-security-policy'], ARTIFACT_CSP);
    assert.match(page.text, /E2E report/);
    assert.equal((await get(lanPort, '/api/mcp/artifacts', { ...auth, 'x-shephrd-pane': 'w1:p2' })).status, 404, 'agent routes stay off the LAN');
    assert.equal((await get(lanPort, `${artifact.path}../../artifacts?workspace=w1`, auth)).status, 404);
  });
});
