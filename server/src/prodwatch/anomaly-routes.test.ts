import './test-isolate.ts';
import assert from 'node:assert/strict';
import http from 'node:http';
import type { AddressInfo } from 'node:net';
import { after, before, beforeEach, describe, it } from 'node:test';
import express from 'express';
import type { Anomaly } from '@shephrd/shared';
import { localOnly } from '../http/guard.ts';
import { db } from '../store/db.ts';
import { anomalyRouter } from './anomaly-routes.ts';
import { MUTE_FOREVER, ProdWatchPipeline } from './pipeline.ts';
import { getAnomaly, saveAnomaly } from './store.ts';

const T0 = Date.parse('2026-12-05T10:00:00Z');
let seq = 0;
const make = (over: Partial<Anomaly> = {}): Anomaly => {
  const a: Anomaly = { id: `an-r${++seq}`, workspaceId: 'wr', sourceId: 's', fingerprint: `f${seq}`, kind: 'new-error-group', severity: 'low', firstSeen: T0, lastSeen: T0 + seq, count: 1, state: 'open', cooldownUntil: null, requestId: null, prUrl: null, issueUrl: null, cardId: null, summary: 'x', evidenceRedacted: [], ...over };
  saveAnomaly(a);
  return a;
};

describe('anomaly routes', () => {
  let server: http.Server;
  let port = 0;
  let published = 0;
  const call = (method: string, p: string, body?: unknown, headers: Record<string, string> = { 'X-Shephrd': '1' }): Promise<{ status: number; body: any }> =>
    new Promise((resolve, reject) => {
      const data = body === undefined ? undefined : JSON.stringify(body);
      const req = http.request({ host: '127.0.0.1', port, method, path: p, headers: { host: `127.0.0.1:${port}`, ...headers, ...(data ? { 'content-type': 'application/json', 'content-length': Buffer.byteLength(data) } : {}) } }, (res) => {
        let raw = '';
        res.on('data', (c) => (raw += c));
        res.on('end', () => resolve({ status: res.statusCode ?? 0, body: raw ? JSON.parse(raw) : null }));
      });
      req.on('error', reject);
      if (data) req.write(data);
      req.end();
    });

  before(async () => {
    const pipeline = new ProdWatchPipeline({ now: () => T0, raiseCard: async () => ({ requestId: 'r', card: 'ask:r' }), sendBrief: () => {} });
    pipeline.publish = () => void published++;
    const app = express();
    app.use(express.json());
    app.use('/api', localOnly, anomalyRouter(pipeline));
    server = http.createServer(app);
    await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
    port = (server.address() as AddressInfo).port;
  });
  after(() => void server.close());
  beforeEach(() => db.exec(`DELETE FROM anomalies`));

  it('lists the live anomalies, newest first; ?all=1 includes finished ones; ?workspace= filters', async () => {
    const a = make();
    const b = make({ state: 'triaged' });
    const gone = make({ state: 'dismissed' });
    const other = make({ workspaceId: 'wz' });
    const ids = (r: { body: Anomaly[] }) => r.body.map((x) => x.id);
    assert.deepEqual(ids(await call('GET', '/api/anomalies')), [other.id, b.id, a.id]);
    assert.ok(ids(await call('GET', '/api/anomalies?all=1')).includes(gone.id));
    assert.deepEqual(ids(await call('GET', '/api/anomalies?workspace=wz')), [other.id]);
    assert.equal((await call('GET', `/api/anomalies/${a.id}`)).body.id, a.id);
    assert.equal((await call('GET', '/api/anomalies/an-none')).status, 404);
  });

  it('mute (7 days or forever) and dismiss change the state and publish', async () => {
    const before = published;
    const a = make();
    const m = await call('POST', `/api/anomalies/${a.id}/mute`, {});
    assert.equal(m.status, 200);
    assert.deepEqual([m.body.state, m.body.cooldownUntil], ['muted', T0 + 7 * 86_400_000]);
    const f = make();
    assert.equal((await call('POST', `/api/anomalies/${f.id}/mute`, { forever: true })).body.cooldownUntil, MUTE_FOREVER);
    const d = make();
    assert.equal((await call('POST', `/api/anomalies/${d.id}/dismiss`)).body.state, 'dismissed');
    assert.equal(published - before, 3);
    assert.equal(getAnomaly(d.id)!.state, 'dismissed');
  });

  it('an invalid step is a 409 invalid_transition and an unknown id a 404', async () => {
    const a = make({ state: 'dismissed' });
    const r = await call('POST', `/api/anomalies/${a.id}/dismiss`);
    assert.deepEqual([r.status, r.body.error], [409, 'invalid_transition']);
    assert.equal((await call('POST', '/api/anomalies/an-none/mute')).status, 404);
  });

  it('open-issue is 409 not_available until its ticket lands; start-work needs research to have triaged it', async () => {
    const a = make({ state: 'triaged' });
    let r = await call('POST', `/api/anomalies/${a.id}/open-issue`);
    assert.deepEqual([r.status, r.body.error], [409, 'not_available']);
    r = await call('POST', `/api/anomalies/${a.id}/start-work`);
    assert.deepEqual([r.status, r.body.error], [409, 'not_triaged']);
    assert.equal(getAnomaly(a.id)!.state, 'triaged');
    assert.equal((await call('POST', '/api/anomalies/an-none/start-work')).status, 404);
  });

  it('sits behind the guard: a request without the Shephrd header is refused and changes nothing', async () => {
    const a = make();
    const r = await call('POST', `/api/anomalies/${a.id}/dismiss`, undefined, {});
    assert.ok(r.status === 403 || r.status === 401, String(r.status));
    assert.equal(getAnomaly(a.id)!.state, 'open');
  });
});
