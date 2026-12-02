import './test-data-dir.ts';
import assert from 'node:assert/strict';
import { randomBytes } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { after, before, test } from 'node:test';
import type { MigrationExport, MigrationJob, MigrationManifest } from '@shephrd/shared';
import { gitState, pair, Relay, RelayStopped, sha256, sleep, smallProject, type Machine } from '../../scripts/migration-fixture.ts';

/**
 * The fault matrix, part two: faults injected between two real server processes (scripts/migration-fixture.ts). Each
 * row has a repo and a destination Workspace of its own, and ends with the two end-state checks: the destination has the
 * whole project or none of it, and the source is unchanged.
 */

let src: Machine;
let dst: Machine;
let stop: () => Promise<void>;
before(async () => {
  ({ src, dst, stop } = await pair({ src: 'faults-src', dst: 'faults-dst' }));
});
after(async () => {
  await stop?.();
});

const MB = 1024 * 1024;
const getJob = async (id: string) => (await dst.api('GET', `/jobs/${id}`)).json as MigrationJob;
const rowsIn = async (ws: string) => (await dst.sql<{ n: number }>(`SELECT (SELECT count(*) FROM requests WHERE workspace_id = ?1) + (SELECT count(*) FROM closed_sessions WHERE workspace_id = ?1) + (SELECT count(*) FROM plans WHERE workspace_id = ?1) AS n`, ws))[0]!.n;
const jobDir = (id: string) => path.join(dst.dataDir, 'migration', 'jobs', id);

/** A scanned project whose job exists on the destination; its destination Workspace is `<ws>D`. */
async function prepared(ws: string, o: { uploads?: number[]; relay?: Relay } = {}) {
  const p = await smallProject(src, { repo: ws.toLowerCase(), ws, uploads: o.uploads });
  dst.state({ openAs: `${ws}D` });
  const relay = o.relay ?? new Relay(src, dst);
  const e = await relay.exportOf(ws);
  assert.equal(e.state, 'ready', JSON.stringify(e.blockers) + e.error);
  const created = await relay.job(e);
  return { ...p, relay, e, job: created.job, created, source: gitState(p.root), into: `${ws}D` };
}
type Prepared = Awaited<ReturnType<typeof prepared>>;

/** End-state rule: the destination has all of the project or none of it; the source is as it was. */
async function endState(p: Prepared, whole: boolean) {
  const job = await getJob(p.job.id);
  if (whole) {
    assert.equal(job.state, 'done', JSON.stringify(job.problem));
    assert.ok((await rowsIn(p.into)) > 0);
  } else {
    assert.notEqual(job.state, 'done');
    assert.equal(await rowsIn(p.into), 0);
    assert.equal(job.receipt, null);
  }
  assert.equal(gitState(p.root), p.source);
  assert.equal(((await src.api('GET', `/exports/${p.e.exportId}`)).json as MigrationExport).state, 'ready');
}

async function finish(p: Prepared, relay = p.relay) {
  await relay.transfer(p.e, p.job.id);
  return relay.run(p.e, p.job.id);
}

test('private auth', async () => {
  dst.state({ login: 'signed-out' });
  const p = await prepared('wAuth');
  await p.relay.transfer(p.e, p.job.id);
  await dst.api('POST', `/jobs/${p.job.id}/start`, {});
  const blocked = await p.relay.waitJob(p.job.id);
  assert.equal(blocked.state, 'blocked');
  assert.equal(blocked.problem?.code, 'auth');
  assert.equal(blocked.problem?.command, 'gh auth login');
  assert.match(blocked.problem!.message, /GitHub isn’t signed in on faults-dst/);
  await endState(p, false);
  dst.state({ login: 'signed-in' });
  await dst.api('POST', `/jobs/${p.job.id}/retry`, {});
  await p.relay.waitJob(p.job.id);
  await endState(p, true);
});

test('low disk before', async () => {
  dst.state({ freeBytes: 1000 });
  const p = await prepared('wDiskA');
  assert.equal(p.job.state, 'paused');
  assert.equal(p.job.problem?.code, 'disk');
  assert.match(p.job.problem!.message, /has 0\.0 GB free and the project needs about/);
  assert.equal(p.job.storage?.freeBytes, 1000);
  // Nothing staged, nothing taken.
  assert.ok(!fs.existsSync(path.join(jobDir(p.job.id), 'manifest.json')));
  assert.deepEqual(fs.readdirSync(path.join(jobDir(p.job.id), 'blobs')), []);
  const refused = await dst.api('PUT', `/jobs/${p.job.id}/manifest?offset=0`, Buffer.from('{}'));
  assert.equal(refused.status, 409);
  await endState(p, false);
  dst.state({ freeBytes: 1e12 });
  assert.equal(((await dst.api('POST', `/jobs/${p.job.id}/retry`, {})).json as MigrationJob).state, 'waiting');
  await finish(p);
  await endState(p, true);

  // A request whose estimate is zero, while the files alone need more than is free: the destination trusts the estimate.
  dst.state({ freeBytes: 1000 });
  const q = await smallProject(src, { repo: 'zero-estimate', ws: 'wDiskZ', uploads: [3000] });
  const relay = new Relay(src, dst);
  const e = await relay.exportOf('wDiskZ');
  const zero = Object.fromEntries(Object.keys(e.estimate!).map((k) => [k, 0]));
  const { job } = await relay.job(e, { ...Relay.request(e), estimate: zero as never });
  assert.equal(job.state, 'waiting', 'recorded: preflight checks the relayed estimate, not the manifest’s file sizes');
  assert.equal((await dst.api('POST', `/jobs/${job.id}/cancel`, {})).json.state, 'cancelled');
  assert.ok(q.root);
  dst.state({ freeBytes: 1e12 });
});

test('low disk during', async () => {
  const p = await prepared('wDiskB', { uploads: [5000] });
  await p.relay.transfer(p.e, p.job.id);
  dst.state({ freeBytes: 1000 });
  await dst.api('POST', `/jobs/${p.job.id}/start`, {});
  const paused = await p.relay.waitJob(p.job.id);
  assert.equal(paused.state, 'paused');
  assert.equal(paused.step, 'clone');
  assert.equal(paused.problem?.code, 'disk');
  assert.ok(!fs.existsSync(path.join(dst.code, 'wdiskb')));
  await endState(p, false);
  dst.state({ freeBytes: 1e12 });
  await dst.api('POST', `/jobs/${p.job.id}/retry`, {});
  await p.relay.waitJob(p.job.id);
  await endState(p, true);
});

/** Bytes of the upload of `bytes`, in the manifest. */
const bigBlob = (m: MigrationManifest, bytes: number) => m.blobs.find((b) => b.bytes === bytes)!;
const manifestOf = async (e: MigrationExport) => JSON.parse((await new Relay(src, dst).fetchAll(`/exports/${e.exportId}/manifest`, e.manifestBytes)).toString()) as MigrationManifest;

test('disconnect', async () => {
  const p = await prepared('wDrop', { uploads: [5 * MB] });
  const cut = new Relay(src, dst, { stopAfterBytes: 2.5 * MB });
  await assert.rejects(cut.transfer(p.e, p.job.id), RelayStopped);
  const mid = await getJob(p.job.id);
  const big = bigBlob(await manifestOf(p.e), 5 * MB);
  assert.ok(!mid.blobsStored.includes(big.sha256));
  const stored = fs.statSync(path.join(jobDir(p.job.id), 'blobs', `${big.sha256}.part`)).size;
  assert.ok(stored > 0 && stored < big.bytes);
  // A new relay that remembers nothing: it starts where the destination says, and sends nothing twice.
  const fresh = new Relay(src, dst);
  await fresh.transfer(p.e, p.job.id);
  assert.equal(Math.min(...fresh.puts.filter((x) => x.file.endsWith(big.sha256)).map((x) => x.offset)), stored);
  assert.ok(!fresh.puts.some((x) => x.file.endsWith('/manifest') || mid.blobsStored.some((s) => x.file.endsWith(s))));
  assert.equal(fresh.puts.filter((x) => x.file.endsWith(big.sha256)).reduce((n, x) => n + x.bytes, 0), big.bytes - stored);
  await fresh.run(p.e, p.job.id);
  await endState(p, true);
});

test('restart', async () => {
  // The destination, killed in the transfer: a new process, a new port, the stored length.
  const p = await prepared('wRestartA', { uploads: [5 * MB] });
  await assert.rejects(new Relay(src, dst, { stopAfterBytes: 2 * MB }).transfer(p.e, p.job.id), RelayStopped);
  const port = dst.port;
  await dst.restart();
  assert.notEqual(dst.port, port);
  await finish(p, new Relay(src, dst));
  await endState(p, true);

  // In the clone: the folder it left half made does not stop the next process.
  const q = await prepared('wRestartB');
  await q.relay.transfer(q.e, q.job.id);
  const cloned = dst.read().cloned.length;
  dst.state({ cloneDelayMs: 5000 });
  await dst.api('POST', `/jobs/${q.job.id}/start`, {});
  for (let i = 0; i < 200 && dst.read().cloned.length === cloned; i++) await sleep(25);
  await sleep(200);
  await dst.kill();
  const half = path.join(dst.code, 'wrestartb');
  assert.ok(fs.existsSync(path.join(half, '.git')) && !fs.existsSync(path.join(half, '.git', 'index')), 'a half-made clone');
  dst.state({ cloneDelayMs: 0 });
  await dst.start();
  const done = await q.relay.waitJob(q.job.id);
  assert.equal(done.root, half);
  await endState(q, true);

  // After it was done, before the receipt was fetched: the stored receipt is there to deliver.
  const receipt = done.receipt;
  await dst.restart();
  assert.deepEqual((await getJob(q.job.id)).receipt, receipt);
  assert.equal((await q.relay.receipt(q.e, await getJob(q.job.id))).json.state, 'moved');

  // The source, killed while scanning and while serving a file: the same export id answers with the same bytes.
  await smallProject(src, { repo: 'wrestartc', ws: 'wRestartC', uploads: [5 * MB] });
  const started = (await src.api('POST', '/exports', { workspaceIds: ['wRestartC'] })).json as MigrationExport[];
  await src.restart();
  const relay = new Relay(src, dst);
  const e = await relay.exportOf('wRestartC');
  assert.equal(e.exportId, started[0]!.exportId);
  assert.equal(e.state, 'ready');
  const m = await manifestOf(e);
  const big = bigBlob(m, 5 * MB);
  const first = await src.call('GET', `/api/migration/exports/${e.exportId}/blobs/${big.sha256}?offset=0`);
  await src.restart();
  const rest = await relay.fetchAll(`/exports/${e.exportId}/blobs/${big.sha256}`, big.bytes);
  assert.equal(sha256(Buffer.concat([first.bytes, rest.subarray(first.bytes.length)])), big.sha256);
  assert.equal(sha256(await relay.fetchAll(`/exports/${e.exportId}/manifest`, e.manifestBytes)), e.manifestSha256);
});

test('retry and idempotency', async () => {
  const p = await prepared('wIdem');
  const again = await p.relay.job(p.e);
  assert.equal(again.status, 202);
  assert.equal(again.job.id, p.job.id);
  const done = await finish(p);
  await endState(p, true);
  const rows = await rowsIn(p.into);
  assert.equal(((await dst.api('POST', `/jobs/${p.job.id}/retry`, {})).json as MigrationJob).state, 'done');
  assert.equal((await p.relay.job(p.e)).job.id, p.job.id);
  assert.equal(await rowsIn(p.into), rows);
  const one = await p.relay.receipt(p.e, done);
  const two = await p.relay.receipt(p.e, done);
  assert.deepEqual([one.status, two.status, two.json.state], [200, 200, 'moved']);
  assert.deepEqual(two.json.receipt, one.json.receipt);
});

test('cancel', async () => {
  // In the transfer.
  const p = await prepared('wCancelA', { uploads: [5 * MB] });
  await assert.rejects(new Relay(src, dst, { stopAfterBytes: 2 * MB }).transfer(p.e, p.job.id), RelayStopped);
  const c = (await dst.api('POST', `/jobs/${p.job.id}/cancel`, {})).json as MigrationJob;
  assert.equal(c.state, 'cancelled');
  assert.ok(!fs.existsSync(jobDir(p.job.id)));
  await endState(p, false);

  // After the clone (paused there): cancelled, and the checkout stays.
  const q = await prepared('wCancelB');
  await q.relay.transfer(q.e, q.job.id);
  dst.state({ cloneDelayMs: 1500 });
  await dst.api('POST', `/jobs/${q.job.id}/start`, {});
  await sleep(300);
  await dst.api('POST', `/jobs/${q.job.id}/pause`, {});
  const paused = await q.relay.waitJob(q.job.id);
  dst.state({ cloneDelayMs: 0 });
  assert.equal(paused.state, 'paused');
  assert.deepEqual(paused.done, ['preflight', 'transfer', 'clone']);
  assert.equal(((await dst.api('POST', `/jobs/${q.job.id}/cancel`, {})).json as MigrationJob).state, 'cancelled');
  assert.ok(fs.existsSync(path.join(paused.root!, '.git', 'index')), 'recorded: a cancel keeps the checkout, even one the job cloned');
  await endState(q, false);

  // After the import: refused.
  const r = await prepared('wCancelC');
  await finish(r);
  const late = await dst.api('POST', `/jobs/${r.job.id}/cancel`, {});
  assert.equal(late.status, 409);
  assert.match(late.json.error, /already on this machine/);
  await endState(r, true);
});

/** A job for `bytes` as a manifest of their own (a fresh export id), and its PUT. */
async function offer(e: MigrationExport, edit: (m: MigrationManifest & Record<string, unknown>) => void, o: { tamper?: boolean } = {}) {
  const m = (await manifestOf(e)) as MigrationManifest & Record<string, unknown>;
  m.exportId = randomBytes(16).toString('hex');
  edit(m);
  const bytes = Buffer.from(JSON.stringify(m));
  const relay = new Relay(src, dst);
  const created = await relay.job(e, { ...Relay.request(e), exportId: m.exportId, manifestSha256: sha256(bytes), manifestBytes: bytes.length });
  assert.equal(created.status, 202, JSON.stringify(created.json));
  const sent = Buffer.from(bytes);
  if (o.tamper) sent[sent.length - 2] = sent[sent.length - 2]! ^ 1;
  const put = await dst.api('PUT', `/jobs/${created.job.id}/manifest?offset=0`, sent);
  return { job: await getJob(created.job.id), put, dir: jobDir(created.job.id) };
}

test('bad manifest', async () => {
  const p = await prepared('wBad');
  const rows = await dst.sql<{ n: number }>(`SELECT count(*) AS n FROM requests`);
  const refusedWith = async (why: string, edit: Parameters<typeof offer>[1], message: RegExp) => {
    const { job, dir } = await offer(p.e, edit);
    assert.equal(job.state, 'failed', why);
    assert.equal(job.problem?.code, 'incompatible', why);
    assert.match(job.problem!.message, message, why);
    assert.ok(!fs.existsSync(path.join(dir, 'manifest.json')), why);
  };
  await refusedWith('version', (m) => void (m.version = 2 as never), /can't be used/);
  await refusedWith('format', (m) => void (m.format = 'zip' as never), /can't be used/);
  await refusedWith('table', (m) => void m.records.push({ table: 'secrets' as never, rows: [] }), /can't be used/);
  await refusedWith('column', (m) => void (m.records.find((r) => r.table === 'requests')!.rows[0]!.password = 'x'), /can't be used/);
  await refusedWith('oversize value', (m) => void (m.records.find((r) => r.table === 'requests')!.rows[0]!.json = 'x'.repeat(2 * MB + 1)), /can't be used/);
  await refusedWith('another project', (m) => void (m.repo = { key: 'github.com/acme/other', owner: 'acme', repo: 'other' }), /another project/);
  // Bytes whose hash is not the one in the job request.
  const tampered = await offer(p.e, () => {}, { tamper: true });
  assert.equal(tampered.put.status, 422);
  assert.equal(tampered.put.json.problem.code, 'checksum');
  assert.ok(!fs.existsSync(path.join(tampered.dir, 'manifest.json')));
  // Longer than the 64 MB limit: refused when the job is asked for.
  const huge = await p.relay.job(p.e, { ...Relay.request(p.e), exportId: randomBytes(16).toString('hex'), manifestBytes: 64 * MB + 1 });
  assert.equal(huge.status, 413);
  assert.deepEqual(await dst.sql<{ n: number }>(`SELECT count(*) AS n FROM requests`), rows);
  await endState(p, false);
});

test('chunk rules', async () => {
  const p = await prepared('wChunk', { uploads: [5 * MB] });
  const at = `/jobs/${p.job.id}`;
  const bytes = await p.relay.fetchAll(`/exports/${p.e.exportId}/manifest`, p.e.manifestBytes);
  assert.equal((await dst.api('PUT', `${at}/manifest?offset=0`, Buffer.alloc(4 * MB + 1))).status, 413);
  assert.equal((await dst.call('PUT', `/api/migration${at}/manifest?offset=0`, bytes, { 'Content-Type': 'application/json' })).status, 415);
  const past = await dst.api('PUT', `${at}/manifest?offset=0`, Buffer.concat([bytes, Buffer.from('x')]));
  assert.equal(past.status, 422);
  assert.equal((await dst.api('PUT', `${at}/manifest?offset=0`, bytes.subarray(0, 100))).status, 200);
  const wrong = await dst.api('PUT', `${at}/manifest?offset=0`, bytes.subarray(100));
  assert.equal(wrong.status, 409);
  assert.deepEqual([wrong.json.stored, wrong.json.complete], [100, false]);
  assert.equal((await dst.api('PUT', `${at}/manifest?offset=100`, bytes.subarray(100))).json.complete, true);
  assert.equal((await dst.api('PUT', `${at}/blobs/${'0'.repeat(64)}?offset=0`, Buffer.from('x'))).status, 404);
  // A blob with one byte altered: 422 checksum, dropped, and sent again from 0.
  const big = bigBlob(JSON.parse(bytes.toString()), 5 * MB);
  const data = await p.relay.fetchAll(`/exports/${p.e.exportId}/blobs/${big.sha256}`, big.bytes);
  assert.equal((await dst.api('PUT', `${at}/blobs/${big.sha256}?offset=0`, data.subarray(0, 4 * MB))).status, 200);
  const bad = Buffer.from(data.subarray(4 * MB));
  bad[0] = bad[0]! ^ 1;
  const damaged = await dst.api('PUT', `${at}/blobs/${big.sha256}?offset=${4 * MB}`, bad);
  assert.equal(damaged.status, 422);
  assert.equal(damaged.json.problem.code, 'checksum');
  assert.equal((await getJob(p.job.id)).blobsStored.includes(big.sha256), false);
  await finish(p);
  await endState(p, true);
});

test('traversal: a link in the staging area', async () => {
  // A `.part` file replaced by a link to a file outside: the next chunk is refused, and the file outside is unchanged.
  const p = await prepared('wLink', { uploads: [5000] });
  const at = `/jobs/${p.job.id}`;
  const bytes = await p.relay.fetchAll(`/exports/${p.e.exportId}/manifest`, p.e.manifestBytes);
  await dst.api('PUT', `${at}/manifest?offset=0`, bytes);
  const blob = bigBlob(JSON.parse(bytes.toString()), 5000);
  const outside = path.join(dst.base, 'outside.txt');
  fs.writeFileSync(outside, 'mine\n');
  fs.symlinkSync(outside, path.join(jobDir(p.job.id), 'blobs', `${blob.sha256}.part`));
  const data = await p.relay.fetchAll(`/exports/${p.e.exportId}/blobs/${blob.sha256}`, blob.bytes);
  const stored = fs.lstatSync(path.join(jobDir(p.job.id), 'blobs', `${blob.sha256}.part`)).size;
  const res = await dst.api('PUT', `${at}/blobs/${blob.sha256}?offset=${stored}`, data.subarray(0, 10));
  assert.notEqual(res.status, 200);
  assert.equal(fs.readFileSync(outside, 'utf8'), 'mine\n');
  fs.rmSync(path.join(jobDir(p.job.id), 'blobs', `${blob.sha256}.part`));
  await finish(p);
  await endState(p, true);
  assert.equal(fs.readFileSync(outside, 'utf8'), 'mine\n');
});
