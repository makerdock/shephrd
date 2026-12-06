import './test-isolate.ts';
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import http from 'node:http';
import type { AddressInfo } from 'node:net';
import { after, before, describe, it } from 'node:test';
import express from 'express';
import { PRODWATCH_DEFAULT_SETTINGS, type ServerEvent } from '@shephrd/shared';
import { localOnly } from '../http/guard.ts';
import { prodwatchSettingsRouter } from './settings-route.ts';
import { getSettings } from './store.ts';

assert.ok(process.env.SHEPHRD_DATA_DIR, 'run through `npm test` (SHEPHRD_DATA_DIR must be a temp dir)');

function call(port: number, method: string, p: string, opts: { headers?: Record<string, string>; body?: unknown; host?: string } = {}): Promise<{ status: number; body: any }> {
  return new Promise((resolve, reject) => {
    const data = opts.body === undefined ? undefined : JSON.stringify(opts.body);
    const req = http.request(
      { host: '127.0.0.1', port, method, path: p, headers: { host: opts.host ?? `127.0.0.1:${port}`, ...(data ? { 'content-type': 'application/json', 'content-length': Buffer.byteLength(data) } : {}), ...opts.headers } },
      (res) => {
        let raw = '';
        res.on('data', (c) => (raw += c));
        res.on('end', () => resolve({ status: res.statusCode ?? 0, body: raw.startsWith('{') ? JSON.parse(raw) : raw }));
      },
    );
    req.on('error', reject);
    if (data) req.write(data);
    req.end();
  });
}
const WRITE = { 'X-Shephrd': '1' };

describe('PUT /api/prodwatch/settings', () => {
  const events: ServerEvent[] = [];
  let server: http.Server;
  let port = 0;
  before(async () => {
    const bus = new EventEmitter();
    const app = express();
    app.use(express.json());
    app.use('/api', localOnly, prodwatchSettingsRouter({ emit: (ev) => void bus.emit('event', ev) }));
    bus.on('event', (ev: ServerEvent) => events.push(ev));
    server = await new Promise<http.Server>((r) => { const s = app.listen(0, '127.0.0.1', () => r(s)); });
    port = (server.address() as AddressInfo).port;
  });
  after(() => server.close());

  it('patches the mode and caps, answers the stored settings and emits a prodwatch event', async () => {
    assert.deepEqual(getSettings(), PRODWATCH_DEFAULT_SETTINGS);
    const put = await call(port, 'PUT', '/api/prodwatch/settings', { headers: WRITE, body: { mode: 'on', caps: { researchPerDay: 5 } } });
    assert.equal(put.status, 200);
    assert.deepEqual(put.body, { mode: 'on', caps: { ...PRODWATCH_DEFAULT_SETTINGS.caps, researchPerDay: 5 } });
    assert.deepEqual(getSettings(), put.body);
    assert.ok(events.some((e) => e.type === 'prodwatch'));
    const off = await call(port, 'PUT', '/api/prodwatch/settings', { headers: WRITE, body: { mode: 'off' } });
    assert.equal(off.body.mode, 'off');
    assert.equal(off.body.caps.researchPerDay, 5);
  });

  it('refuses a bad body with 400 and changes nothing', async () => {
    const before = getSettings();
    for (const bad of [{ mode: 'loud' }, { caps: { researchPerDay: -1 } }, { caps: { researchPerDay: 1.5 } }, { caps: { nope: 1 } }, []]) {
      assert.equal((await call(port, 'PUT', '/api/prodwatch/settings', { headers: WRITE, body: bad })).status, 400);
    }
    assert.deepEqual(getSettings(), before);
  });

  it('is behind the guard: no X-Shephrd, a foreign Origin or a non-loopback Host is 403', async () => {
    const p = '/api/prodwatch/settings';
    assert.equal((await call(port, 'PUT', p, { body: { mode: 'on' } })).status, 403);
    assert.equal((await call(port, 'PUT', p, { headers: { ...WRITE, Origin: 'https://evil.example' }, body: { mode: 'on' } })).status, 403);
    assert.equal((await call(port, 'PUT', p, { headers: WRITE, host: 'evil.example', body: { mode: 'on' } })).status, 403);
  });
});
