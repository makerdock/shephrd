import './test-isolate.ts';
import assert from 'node:assert/strict';
import http from 'node:http';
import type { AddressInfo } from 'node:net';
import { after, before, test } from 'node:test';
import express from 'express';
import type { ProdWatchResponse } from '@shephrd/shared';
import { ensureJournalSource, prodwatchRouter, shephrdWorkspaces } from './routes.ts';
import { getSourceByKind, setSourceStatus } from './store.ts';

let server: http.Server;
let base = '';
const events: unknown[] = [];

before(async () => {
  const app = express();
  app.use(prodwatchRouter({ state: { workspaces: [] }, emit: (_e, ev) => void events.push(ev) }, { start: false }));
  server = http.createServer(app);
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
  base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
});
after(() => void server.close());

test('GET /prodwatch returns the settings, sources and open anomalies in the shared shape', async () => {
  const r = await fetch(`${base}/prodwatch`);
  assert.equal(r.status, 200);
  const body = (await r.json()) as ProdWatchResponse;
  assert.ok(['off', 'detect-only', 'on'].includes(body.settings.mode));
  assert.ok(Array.isArray(body.state.sources) && Array.isArray(body.state.anomalies));
  assert.equal(typeof body.state.budget.day, 'string');
});

test('prodwatch is read-only: no write verbs on /prodwatch', async () => {
  for (const method of ['POST', 'PUT', 'DELETE', 'PATCH']) assert.equal((await fetch(`${base}/prodwatch`, { method })).status, 404, method);
});

test('the journal source is created once, for a Shephrd checkout, on Linux only', () => {
  assert.deepEqual(shephrdWorkspaces([{ id: 'x', root: null }, { id: 'y', root: '/nonexistent' }]), []);
  assert.equal(ensureJournalSource(['pwr-ws'], 1, 'darwin'), null);
  assert.equal(ensureJournalSource([], 1, 'linux'), null);
  const s = ensureJournalSource(['pwr-ws'], 1, 'linux')!;
  assert.equal(s.status, 'connected');
  assert.deepEqual(s.connection, { via: 'local', ref: null });
  assert.equal(ensureJournalSource(['pwr-ws'], 2, 'linux'), null, 'already there: not replaced');
  assert.equal(getSourceByKind('pwr-ws', 'shephrd-journal')!.createdAt, 1);
  setSourceStatus(s.id, 'declined'); // the data dir is shared with the scanner tests: don't leave a live source behind
});
