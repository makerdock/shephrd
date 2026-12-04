import './test-data-dir.ts';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import http from 'node:http';
import type { AddressInfo } from 'node:net';
import path from 'node:path';
import { after, before, test } from 'node:test';
import express from 'express';
import type { MigrationExport, MigrationJob, MigrationManifest } from '@shephrd/shared';
import { createLanApp, LAN_ALLOWLIST } from '../lan/app.ts';
import { LanDevices } from '../lan/devices.ts';
import { Pairing } from '../lan/pairing.ts';
import { db } from '../store/db.ts';
import { Exports } from './exports.ts';
import { Jobs } from './jobs.ts';
import { migrationRoutes } from './routes.ts';
import { destHost, machine, messySource, remoteRepo, requestOf, rows, scan, sourceHost, tmp, write } from './test-fixtures.ts';

const remote = remoteRepo();
const [a, b] = [machine(remote, 'a'), machine(remote, 'b')];
messySource(a);
rows('wHS');
write(path.join(a.uploadsDir('wHS'), 'aaaaaaaaaaaaaaaa.png'), '\0'.repeat(5_000_000));
write(path.join(a.uploadsDir('wHS'), 'bbbbbbbbbbbbbbbb.png'), '');
const exportsHere = new Exports(sourceHost(a, { ws: 'wHS' }));
const jobs = new Jobs(destHost(b, { ws: 'wHD' }));
const api = express.Router();
api.use(express.json({ limit: '256kb' }));
api.use(migrationRoutes({ exports: exportsHere, jobs, inventory: async () => ({ at: 1, projects: [] }), storage: async () => ({ path: '/', freeBytes: 1, totalBytes: 2 }) }));

let local: http.Server;
let lan: http.Server;
let tokens: { phone: string; full: string };
const listen = (app: express.Express) => new Promise<http.Server>((r) => { const s: http.Server = app.listen(0, '127.0.0.1', () => r(s)); });
before(async () => {
  local = await listen(express().use('/api', api));
  const devices = new LanDevices(db);
  tokens = { phone: devices.issue('phone', 'phone').token, full: devices.issue('mac', 'full').token };
  lan = await listen(createLanApp({ api, auditFile: path.join(tmp('audit'), 'audit.jsonl'), devices, pairing: new Pairing(), host: () => '127.0.0.1' }).app);
});
after(() => {
  for (const s of [local, lan]) {
    s.closeAllConnections();
    s.close();
  }
});

const call = async (method: string, at: string, body?: Buffer | object, headers: Record<string, string> = {}, server = local) => {
  const raw = Buffer.isBuffer(body);
  const res = await fetch(`http://127.0.0.1:${(server.address() as AddressInfo).port}/api/migration${at}`, {
    method, headers: { ...(body === undefined ? {} : { 'Content-Type': raw ? 'application/octet-stream' : 'application/json' }), ...headers }, body: body === undefined ? undefined : raw ? new Uint8Array(body) : JSON.stringify(body),
  });
  const bytes = Buffer.from(await res.arrayBuffer());
  let json: unknown = null;
  try {
    json = JSON.parse(bytes.toString());
  } catch {}
  return { status: res.status, bytes, json, length: res.headers.get('content-length') };
};

test('chunks both ways over HTTP, with every refusal in the contract', async () => {
  const started = await call('POST', '/exports', { workspaceIds: ['wHS'] });
  assert.equal(started.status, 202);
  await exportsHere.idle();
  const e = await scan(exportsHere, 'wHS');
  assert.equal((await call('GET', `/exports/${e.exportId}`)).status, 200);
  assert.equal((await call('GET', '/exports/nope')).status, 404);
  const man = await call('GET', `/exports/${e.exportId}/manifest?offset=0`);
  assert.equal(man.length, String(e.manifestBytes));
  assert.equal(createHash('sha256').update(man.bytes).digest('hex'), e.manifestSha256);
  const m = man.json as MigrationManifest;
  const big = m.blobs.find((x) => x.bytes === 5_000_000)!;
  const one = await call('GET', `/exports/${e.exportId}/blobs/${big.sha256}?offset=0`);
  assert.equal(one.bytes.length, 4 * 1024 * 1024);
  const two = await call('GET', `/exports/${e.exportId}/blobs/${big.sha256}?offset=${one.bytes.length}`);
  assert.equal(one.bytes.length + two.bytes.length, big.bytes);
  assert.equal((await call('GET', `/exports/${e.exportId}/blobs/${big.sha256}?offset=5000000`)).status, 416);
  assert.equal((await call('GET', `/exports/${e.exportId}/blobs/${big.sha256}?offset=-1`)).status, 400);
  assert.equal((await call('GET', `/exports/${e.exportId}/blobs/${'0'.repeat(64)}`)).status, 404);

  const made = await call('POST', '/jobs', requestOf(e));
  assert.equal(made.status, 202);
  const id = (made.json as MigrationJob).id;
  const put = (at: string, body: Buffer | object, headers = {}) => call('PUT', `/jobs/${id}${at}`, body, headers);
  // A blob before its manifest, JSON, an oversized chunk, too many bytes, a wrong offset.
  assert.deepEqual((await put(`/blobs/${big.sha256}?offset=0`, Buffer.from('x'))).json, { error: 'The project’s records haven’t arrived yet.', stored: 0, complete: false });
  assert.equal((await put('/manifest?offset=0', m)).status, 415);
  assert.equal((await put('/manifest?offset=0', Buffer.alloc(4 * 1024 * 1024 + 1))).status, 413);
  assert.equal((await put('/manifest?offset=0', Buffer.alloc(e.manifestBytes + 1))).status, 422);
  const wrong = await put('/manifest?offset=7', man.bytes.subarray(7));
  assert.deepEqual([wrong.status, wrong.json], [409, { error: 'The next chunk starts elsewhere.', stored: 0, complete: false }]);
  // Damaged: dropped, and sent again from 0.
  const bad = Buffer.from(man.bytes);
  bad[bad.length - 2]! ^= 1;
  const damaged = await put('/manifest?offset=0', bad);
  assert.equal(damaged.status, 422);
  assert.equal((damaged.json as { problem: { code: string }; stored: number }).problem.code, 'checksum');
  assert.equal(jobs.get(id).state, 'waiting');
  assert.deepEqual((await put('/manifest?offset=0', man.bytes.subarray(0, 10))).json, { stored: 10, complete: false });
  assert.deepEqual((await put('/manifest?offset=10', man.bytes.subarray(10))).json, { stored: e.manifestBytes, complete: true });
  const again = await put('/manifest?offset=0', man.bytes);
  assert.deepEqual([again.status, (again.json as { stored: number; complete: boolean }).complete], [409, true]);
  assert.equal((await put(`/blobs/${'0'.repeat(64)}?offset=0`, Buffer.from('x'))).status, 404);
  assert.ok(jobs.get(id).blobsStored.includes(createHash('sha256').digest('hex'))); // an empty file needs no bytes
  assert.deepEqual((await put(`/blobs/${big.sha256}?offset=0`, one.bytes)).json, { stored: one.bytes.length, complete: false });
  assert.deepEqual((await put(`/blobs/${big.sha256}?offset=3`, two.bytes)).json, { error: 'The next chunk starts elsewhere.', stored: one.bytes.length, complete: false });
  assert.deepEqual((await put(`/blobs/${big.sha256}?offset=${one.bytes.length}`, two.bytes)).json, { stored: big.bytes, complete: true });
  assert.equal((await call('POST', `/jobs/${id}/start`)).status, 409);
  const bundle = m.blobs.find((x) => x.kind === 'git-bundle')!;
  const spoiled = await put(`/blobs/${bundle.sha256}?offset=0`, Buffer.alloc(bundle.bytes));
  assert.deepEqual([spoiled.status, (spoiled.json as { stored: number }).stored], [422, 0]);
  await put(`/blobs/${bundle.sha256}?offset=0`, (await call('GET', `/exports/${e.exportId}/blobs/${bundle.sha256}`)).bytes);
  assert.equal((await call('POST', `/jobs/${id}/start`)).status, 200);
  await jobs.idle();
  const job = (await call('GET', `/jobs/${id}`)).json as MigrationJob;
  assert.equal(job.state, 'done', JSON.stringify(job.problem));
  assert.equal((await call('POST', `/exports/${e.exportId}/receipt`, { ...job.receipt!, blobs: 1 })).status, 409);
  assert.equal(((await call('POST', `/exports/${e.exportId}/receipt`, job.receipt!)).json as MigrationExport).state, 'moved');
  assert.equal((await call('DELETE', `/exports/${e.exportId}`)).status, 409);
  assert.equal((await call('POST', `/jobs/${id}/cancel`)).status, 409);
  assert.equal((await call('GET', '/inventory')).status, 200);
  assert.equal((await call('GET', '/storage')).status, 200);
});

test('a phone reaches none of it; a full-scope Mac does', async () => {
  assert.ok(!LAN_ALLOWLIST.some((r) => /migration/.test(r.path)));
  const routes: [string, string][] = [
    ['GET', '/inventory'], ['GET', '/storage'], ['POST', '/exports'], ['GET', '/exports'], ['GET', '/exports/x'], ['GET', '/exports/x/manifest'], ['GET', '/exports/x/blobs/y'], ['POST', '/exports/x/recheck'], ['POST', '/exports/x/receipt'], ['DELETE', '/exports/x'],
    ['POST', '/jobs'], ['GET', '/jobs'], ['GET', '/jobs/x'], ['PUT', '/jobs/x/manifest'], ['PUT', '/jobs/x/blobs/y'], ...['start', 'retry', 'pause', 'cancel', 'assist'].map((s): [string, string] => ['POST', `/jobs/x/${s}`]),
  ];
  for (const [method, at] of routes) {
    const phone = await call(method, at, undefined, { Authorization: `Bearer ${tokens.phone}` }, lan);
    assert.equal(phone.status, 404, `${method} ${at}`);
    assert.ok(!/export here|move here/.test(phone.bytes.toString()));
    const full = await call(method, at, undefined, { Authorization: `Bearer ${tokens.full}` }, lan);
    assert.ok(full.status < 400 || /export here|move here|must be|isn’t/.test(full.bytes.toString()), `${method} ${at} → ${full.status} ${full.bytes}`);
    assert.equal((await call(method, at, undefined, {}, lan)).status, 401);
  }
});
