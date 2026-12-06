import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import fs from 'node:fs';
import http from 'node:http';
import type { AddressInfo } from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { after, before, describe, it } from 'node:test';
import express from 'express';

/**
 * File secrets (`request_secret` with `kind: 'file'`): the upload route, over the Mac's guarded loopback route and a paired
 * phone's LAN app. The file lands at mode 600 under <dataDir>/secrets; the agent hears {saved, name, path}; a wrong type,
 * an empty or oversized file, an unpaired caller and a request that is not a file card are all refused; nothing is logged.
 */
const tmp = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'shephrd-secret-files-')));
process.env.SHEPHRD_DATA_DIR = path.join(tmp, 'data');
fs.mkdirSync(process.env.SHEPHRD_DATA_DIR, { recursive: true });
const { localOnly } = await import('../http/guard.ts');
const { redactJsonBodies } = await import('../http/redact-out.ts');
const { createLanApp } = await import('../lan/app.ts');
const { LanDevices } = await import('../lan/devices.ts');
const { Pairing } = await import('../lan/pairing.ts');
const { redact } = await import('../redact.ts');
const { SecretRequests, allowedRoots, MAX_FILE_BYTES } = await import('./requests.ts');
const { secretRouter } = await import('./routes.ts');

const logged: string[] = [];
for (const k of ['log', 'info', 'warn', 'error', 'debug'] as const) {
  const orig = console[k].bind(console);
  console[k] = (...a: unknown[]) => {
    logged.push(a.map(String).join(' '));
    orig(...a);
  };
}

const root = path.join(tmp, 'repo');
fs.mkdirSync(root, { recursive: true });
const wsAgentTab = { id: 'w1:t1', name: 'Workspace agent', level: 'workspace', agents: [{ paneId: 'w1:p1', cwd: root }], spawned: [] };
const workspaces = [{ id: 'w1', name: 'shop', root, orchestrators: [wsAgentTab] }];
const fleet = Object.assign(new EventEmitter(), { state: { workspaces }, orchestratorOf: () => wsAgentTab, workspaceOf: () => workspaces[0], refreshNow: () => {} });
const requests = new SecretRequests(Date.now, null);
const caller = { workspace: workspaces[0] as never, orchestrator: null, paneId: null, level: 'workspace' as const };
const open = (input: Record<string, unknown>) => requests.open(caller, { why: 'Apple push key.', howTo: '1. Go.', ...input }, allowedRoots(workspaces as never));

const P8 = '-----BEGIN PRIVATE KEY-----\nMIGTAgEAMBMGByqGSM49AgEGCCqGSM49AwEHBHkwdwIBAQQgZq8vT3xLm9Pw2Rk7\nYb4Nc6Hd1Js5Gf0AqwErtYuIoPlkjhgfdsazxcvbnmQWERTYUIOPASDFGHJKLZXCV\n-----END PRIVATE KEY-----\n';
const mac = { 'x-shephrd': '1' };

type Reply = { status: number; body: any };
function upload(port: number, id: string, filename: string, bytes: Buffer, headers: Record<string, string> = {}): Promise<Reply> {
  return new Promise((resolve, reject) => {
    const req = http.request(
      {
        host: '127.0.0.1',
        port,
        path: `/api/secrets/${id}/file?filename=${encodeURIComponent(filename)}`,
        method: 'POST',
        headers: { host: `127.0.0.1:${port}`, 'content-type': 'application/octet-stream', 'content-length': bytes.length, ...headers },
      },
      (res) => {
        let text = '';
        res.on('data', (c) => (text += c));
        res.on('end', () => resolve({ status: res.statusCode!, body: text ? JSON.parse(text) : null }));
      },
    );
    req.on('error', (e) => (bytes.length > MAX_FILE_BYTES ? resolve({ status: 413, body: null }) : reject(e)));
    req.end(bytes);
  });
}
function postJson(port: number, p: string, body: unknown, headers: Record<string, string> = {}): Promise<Reply> {
  return new Promise((resolve, reject) => {
    const data = JSON.stringify(body);
    const req = http.request({ host: '127.0.0.1', port, path: p, method: 'POST', headers: { host: `127.0.0.1:${port}`, 'content-type': 'application/json', 'content-length': Buffer.byteLength(data), ...headers } }, (res) => {
      let text = '';
      res.on('data', (c) => (text += c));
      res.on('end', () => resolve({ status: res.statusCode!, body: text ? JSON.parse(text) : null }));
    });
    req.on('error', reject);
    req.end(data);
  });
}

describe('file secrets', () => {
  let local: http.Server;
  let lanServer: http.Server;
  let localPort = 0;
  let lanPort = 0;
  const pairing = new Pairing();
  before(async () => {
    const api = express.Router();
    api.use(express.json({ limit: '256kb' }));
    api.use(redactJsonBodies);
    api.use(secretRouter(fleet as never, requests));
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

  it('a .p8 from the Mac is stored 600 under the data dir; the agent gets {saved, name, path}', async () => {
    const req = await open({ name: 'APNS_AUTH_KEY', kind: 'file', accept: ['.p8'] });
    assert.equal(req.kind, 'file');
    assert.deepEqual(req.accept, ['.p8']);
    assert.equal(req.target, path.join(tmp, 'data', 'secrets', 'APNS_AUTH_KEY.p8'));
    const waiting = requests.wait(req.id);
    const r = await upload(localPort, req.id, 'AuthKey_ABC123.P8', Buffer.from(P8), mac);
    assert.equal(r.status, 200, JSON.stringify(r.body));
    assert.deepEqual(r.body, { ok: true, saved: true, name: 'APNS_AUTH_KEY', path: req.target });
    assert.deepEqual(await waiting, { saved: true, name: 'APNS_AUTH_KEY', path: req.target });
    assert.equal(fs.readFileSync(req.target, 'utf8'), P8);
    assert.equal(fs.statSync(req.target).mode & 0o777, 0o600);
    assert.equal(fs.statSync(path.dirname(req.target)).mode & 0o777, 0o700);
    assert.equal(redact(`cat: ${P8.split('\n')[1]}`).includes(P8.split('\n')[1]!), false, 'the contents are redacted from later text');
    assert.equal(requests.forWorkspace('w1').length, 0);
  });

  it('refuses a wrong type, an empty file, an oversized one, a pasted value, and a text card', async () => {
    const req = await open({ name: 'APNS_AUTH_KEY', accept: ['.p8'] });
    assert.equal((await upload(localPort, req.id, 'notes.txt', Buffer.from('hello'), mac)).status, 400);
    assert.equal((await upload(localPort, req.id, 'k.p8', Buffer.alloc(0), mac)).status, 400);
    assert.equal((await upload(localPort, req.id, 'k.p8', Buffer.alloc(MAX_FILE_BYTES + 1, 65), mac)).status, 413);
    assert.equal((await postJson(localPort, `/api/secrets/${req.id}/answer`, { value: 'abc-def-ghi-jkl' }, mac)).status, 400, 'a file card takes no pasted value');
    assert.ok(requests.get(req.id), 'still open after every refusal');
    assert.equal(fs.existsSync(path.join(tmp, 'data', 'secrets', 'APNS_AUTH_KEY.txt')), false);

    const text = await open({ name: 'SOME_KEY', target: path.join(tmp, 'data', '.env') });
    assert.equal((await upload(localPort, text.id, 'k.p8', Buffer.from(P8), mac)).status, 400);
    assert.equal((await upload(localPort, 'no-such-id', 'k.p8', Buffer.from(P8), mac)).status, 409);
  });

  it('an unpaired phone and a Mac call without X-Shephrd are refused; a paired phone is accepted', async () => {
    const req = await open({ name: 'APNS_AUTH_KEY', accept: ['.p8'] });
    assert.equal((await upload(lanPort, req.id, 'k.p8', Buffer.from(P8))).status, 401);
    assert.equal((await upload(lanPort, req.id, 'k.p8', Buffer.from(P8), { authorization: 'Bearer nope' })).status, 401);
    assert.equal((await upload(localPort, req.id, 'k.p8', Buffer.from(P8))).status, 403);
    assert.ok(requests.get(req.id), 'nothing was saved');
    const { code } = pairing.start();
    const paired = await postJson(lanPort, '/lan/pair', { code, deviceName: 'test phone' });
    const r = await upload(lanPort, req.id, 'k.p8', Buffer.from(P8), { authorization: `Bearer ${paired.body.token}` });
    assert.equal(r.status, 200, JSON.stringify(r.body));
  });

  it('an env target also gets the text (newlines as \\n); a binary file with one is refused whole', async () => {
    const env = path.join(tmp, 'data', '.env');
    const req = await open({ name: 'APNS_KEY_TEXT', accept: ['.p8'], target: env });
    assert.equal(req.envTarget, env);
    assert.equal((await upload(localPort, req.id, 'k.p8', Buffer.from([0xff, 0xfe, 0x00, 0x80]), mac)).status, 400);
    assert.equal(fs.existsSync(path.join(tmp, 'data', 'secrets', 'APNS_KEY_TEXT.p8')), false, 'nothing saved when the env var cannot be');
    assert.equal((await upload(localPort, req.id, 'k.p8', Buffer.from(P8), mac)).status, 200);
    const line = fs.readFileSync(env, 'utf8');
    assert.equal(line, `APNS_KEY_TEXT="${P8.trim().replace(/\n/g, '\\n')}"\n`);
    assert.equal(fs.statSync(env).mode & 0o777, 0o600);
  });

  it('survives a restart: the open file request comes back with its kind and extensions', async () => {
    const f = path.join(tmp, 'persist.json');
    const a = new SecretRequests(Date.now, f);
    const req = await a.open(caller, { name: 'GOOGLE_SA', why: 'x', howTo: '1. Go.', accept: ['.json'] }, allowedRoots(workspaces as never));
    const b = new SecretRequests(Date.now, f);
    const back = b.get(req.id)!;
    assert.equal(back.kind, 'file');
    assert.deepEqual(back.accept, ['.json']);
    assert.equal(back.maxBytes, MAX_FILE_BYTES);
    assert.equal((await b.answerFile(req.id, 'sa.json', Buffer.from('{"a":1}'))).hasOwnProperty('saved'), true);
  });

  it('bad accept lists are refused up front', async () => {
    await assert.rejects(open({ name: 'X_KEY', accept: ['../x'] }), /extension/);
    await assert.rejects(open({ name: 'X_KEY', kind: 'blob' }), /kind/);
  });

  it('nothing secret was logged', () => {
    const all = logged.join('\n');
    for (const l of P8.split('\n').filter((x) => x.length > 20)) assert.equal(all.includes(l), false);
  });
});
