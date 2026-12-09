import assert from 'node:assert/strict';
import http from 'node:http';
import type { AddressInfo } from 'node:net';
import { after, before, beforeEach, describe, it } from 'node:test';
import express from 'express';
import { claimClientId, releaseClientId, resetClientIds, clientIdOf } from '../http/client-ids.ts';
import { redactJsonBodies } from '../http/redact-out.ts';
import { logSendFailure, requestLog } from './request-log.ts';
import { devLogRouter } from './routes.ts';
import { installConsoleCapture, read, record, resetRing, withRequestId } from './ring.ts';

installConsoleCapture();

const SECRET = 'sk-ant-api03-' + 'a'.repeat(40);

describe('server log ring', () => {
  beforeEach(resetRing);

  it('redacts secrets when a line is written and cuts very long lines', () => {
    record('error', `token ${SECRET} leaked`);
    record('info', 'x'.repeat(10_000));
    const { entries } = read();
    assert.ok(!entries[0]!.text.includes(SECRET));
    assert.ok(entries[1]!.text.length <= 2001);
  });

  it('tails by seq, filters by level, text and request id, and reports a gap', () => {
    record('info', 'boot');
    withRequestId('req-1', () => record('error', 'POST /x failed'));
    record('warn', 'slow');
    assert.deepEqual(read({ level: 'warn' }).entries.map((e) => e.text), ['POST /x failed', 'slow']);
    assert.deepEqual(read({ requestId: 'req-1' }).entries.map((e) => e.text), ['POST /x failed']);
    assert.deepEqual(read({ q: 'SLOW' }).entries.map((e) => e.text), ['slow']);
    const page = read({ since: 1 });
    assert.deepEqual(page.entries.map((e) => e.seq), [2, 3]);
    assert.equal(page.next, 3);
    for (let i = 0; i < 5100; i++) record('info', `l${i}`);
    assert.equal(read({ since: 3, limit: 5 }).gap, true);
  });
});

describe('request log and the log route', () => {
  let server: http.Server;
  let port = 0;
  before(async () => {
    const app = express();
    app.use(requestLog);
    app.use(express.json());
    app.use(redactJsonBodies);
    app.use(devLogRouter());
    app.post('/fail', (_req, res) => void res.status(503).json({ error: `agent down, key ${SECRET}` }));
    app.get('/api/composio/mcp', (_req, res) => void res.status(405).json({ error: 'POST only' }));
    app.get('/ok', (_req, res) => void res.json({ ok: true }));
    server = http.createServer(app);
    await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
    port = (server.address() as AddressInfo).port;
  });
  after(() => server.close());
  beforeEach(resetRing);

  it('a failed request leaves a line with its id, status and reason, tagged with the same id; a success none', async () => {
    const ok = await fetch(`http://127.0.0.1:${port}/ok`);
    assert.equal(ok.status, 200);
    const bad = await fetch(`http://127.0.0.1:${port}/fail?secret=1`, { method: 'POST', headers: { 'x-request-id': 'mac-req-0001', 'content-type': 'application/json' }, body: JSON.stringify({ text: 'my private message' }) });
    assert.equal(bad.headers.get('x-request-id'), 'mac-req-0001');
    const lines = read({ requestId: 'mac-req-0001' }).entries;
    assert.equal(lines.length, 1);
    assert.match(lines[0]!.text, /POST \/fail → 503 .*mac-req-0001.*agent down/);
    assert.ok(!lines[0]!.text.includes('secret=1'), 'no query');
    assert.ok(!lines[0]!.text.includes('private message'), 'no body');
    assert.ok(!lines[0]!.text.includes(SECRET));
    assert.equal(read().entries.length, 1);
  });

  it('an MCP client probing GET /api/composio/mcp (405) is a debug line, not a warning', async () => {
    assert.equal((await fetch(`http://127.0.0.1:${port}/api/composio/mcp`)).status, 405);
    const e = read().entries;
    assert.equal(e.length, 1);
    assert.equal(e[0]!.level, 'debug');
    assert.equal(read({ level: 'warn' }).entries.length, 0);
  });

  it('the route answers a page, never a secret, and invents an id when none is sent', async () => {
    record('info', `token=${SECRET}`);
    const r = await fetch(`http://127.0.0.1:${port}/dev/logs?level=info&limit=10`);
    const body = await r.json();
    assert.ok(r.headers.get('x-request-id'));
    assert.ok(!JSON.stringify(body).includes(SECRET));
    assert.equal(body.entries.length, 1);
  });

  it('a send failure is one line with the reason and no message text', () => {
    logSendFailure('session t1', 'box_unreachable', 503);
    assert.match(read().entries[0]!.text, /\[chat-send\] session t1 failed \(503\): box_unreachable/);
  });
});

// Retry across a restart or a respawn: a send that failed gave its id back, so the same id really sends; one that went
// through is a duplicate, so nothing doubles.
describe('idempotent resend across a restart', () => {
  beforeEach(resetClientIds);
  it('failed during the restart → retried with the same id sends once; a third try is a duplicate', () => {
    const id = clientIdOf({ clientId: 'c-restart' });
    assert.equal(claimClientId('agent:w1', id), true); // first send, server then fails/restarts
    releaseClientId('agent:w1', id);
    assert.equal(claimClientId('agent:w1', id), true); // retry after the restart goes through
    assert.equal(claimClientId('agent:w1', id), false); // a second retry does not double it
  });
});
