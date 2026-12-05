import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import fs from 'node:fs';
import http from 'node:http';
import type { AddressInfo } from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { after, before, beforeEach, describe, it } from 'node:test';
import express from 'express';
import type { DataSource, DataSourceKind, ServerEvent, Workspace } from '@shephrd/shared';
import { listActions } from '../audit.ts';
import { localOnly } from '../http/guard.ts';
import { SecretRequests } from '../secrets/requests.ts';
import { decisionRecord, readDecision, resolveDecision } from '../workspace-agent/chat-cards.ts';
import { getRequest, newRequest, saveRequest } from '../workspace-agent/ledger.ts';
import { Connector, NUDGE_EVERY_MS, dedupeId, markNudged, nudgeDue, resolveConnection, type ConnectDeps } from './connect.ts';
import { prodwatchConnectRouter } from './connect-route.ts';
import { syncDetectedSources } from './detect.ts';
import { getSource, getSourceByKind, listSources, setSettings, upsertSource } from './store.ts';

assert.ok(process.env.SHEPHRD_DATA_DIR, 'run through `npm test` (SHEPHRD_DATA_DIR must be a temp dir)');

const SECRET = 'sntrys_FAKE_connect_test_token_0123456789abcdef';
const root = fs.mkdtempSync(path.join(os.tmpdir(), 'pw-connect-'));
const WS = { id: 'w-connect', name: 'Connect', root, orchestrators: [] } as unknown as Workspace;
let seq = 0;

function source(kind: DataSourceKind, over: Partial<DataSource> = {}, workspaceId = WS.id): DataSource {
  return upsertSource({
    id: `ds_${++seq}`,
    workspaceId,
    kind,
    status: 'detected',
    evidence: [`package.json: ${kind}`],
    connection: null,
    cadenceMs: 60_000,
    lastScanAt: null,
    cursor: null,
    baseline: null,
    error: null,
    createdAt: 1000,
    ...over,
  });
}

interface Rig {
  c: Connector;
  bodies: Record<string, unknown>[];
  events: ServerEvent[];
  resolved: string[];
  secrets: SecretRequests;
  keys: Map<string, string>;
  composio: { connected: boolean; links: string[] };
  pick(workspaceId: string, kind: DataSourceKind, label: string): Promise<void>;
}

function rig(over: Partial<ConnectDeps> = {}): Rig {
  const bodies: Record<string, unknown>[] = [];
  const events: ServerEvent[] = [];
  const resolved: string[] = [];
  const keys = new Map<string, string>();
  const secrets = new SecretRequests();
  const composio = { connected: false, links: [] as string[] };
  const c = new Connector({
    workspaces: () => [WS],
    raiseCard: async (workspaceId, body) => {
      bodies.push(body);
      const r = decisionRecord(newRequest(workspaceId, String(body.question), null), readDecision(body), [], { paneId: `agent:${workspaceId}`, at: Date.now(), messageId: null, orchestratorId: null });
      saveRequest(r);
      return { requestId: r.id, card: `ask:${r.id}` };
    },
    resolveCard: (_w, card) => void resolved.push(card),
    composio: {
      key: () => 'ck',
      isConnected: async () => composio.connected,
      connect: async (t: string) => {
        const l = `https://connect.composio.dev/link/${t}`;
        composio.links.push(l);
        return l;
      },
    },
    secretRequests: secrets,
    keyValue: (id) => keys.get(id) ?? null,
    emit: (ev) => void events.push(ev),
    ...over,
  });
  const pick = async (workspaceId: string, kind: DataSourceKind, label: string) => {
    const row = db_card(workspaceId, kind);
    const r = getRequest(row)!;
    const key = r.chat!.choices!.find((x) => x.label === label)!.key;
    saveRequest(resolveDecision(r, key));
    await c.onEvent({ type: 'request', request: getRequest(row)! });
  };
  return { c, bodies, events, resolved, secrets, keys, composio, pick };
}

import { db } from '../store/db.ts';
const db_card = (w: string, k: DataSourceKind) => (db.prepare(`SELECT request_id FROM prodwatch_cards WHERE dedupe_id = ?`).get(dedupeId(w, k)) as { request_id: string }).request_id;

beforeEach(() => {
  for (const s of listSources(WS.id)) db.prepare(`DELETE FROM data_sources WHERE id = ?`).run(s.id);
  db.exec(`DELETE FROM prodwatch_cards; DELETE FROM prodwatch_nudges`);
  setSettings({ mode: 'detect-only' });
});

describe('connect cards', () => {
  it('raises one card per detected source, however often it is asked', async () => {
    source('sentry');
    source('datadog');
    source('axiom', { status: 'declined' });
    const t = rig();
    await t.c.raiseCards(WS.id);
    await t.c.raiseCards(WS.id);
    await Promise.all([t.c.raiseCards(WS.id), t.c.raiseCards(WS.id)]);
    assert.equal(t.bodies.length, 2);
    const sentry = t.bodies.find((b) => String(b.question).includes('Sentry'))!;
    assert.deepEqual((sentry.choices as { label: string }[]).map((x) => x.label), ['Connect', 'Not this one']);
    assert.match(String(sentry.context), /package\.json: sentry/);
    assert.match(String(sentry.context), /connect\.composio\.dev\/link\/sentry/);
    assert.ok(!String(t.bodies.find((b) => String(b.question).includes('Datadog'))!.context).includes('composio.dev'), 'datadog has no Composio link');
    assert.ok(db_card(WS.id, 'sentry'));
  });

  it('raises nothing when Prod watch is off', async () => {
    source('sentry');
    setSettings({ mode: 'off' });
    const t = rig();
    await t.c.raiseCards(WS.id);
    assert.equal(t.bodies.length, 0);
  });

  it('"Not this one" declines, and stays declined across a rescan', async () => {
    source('sentry');
    const t = rig();
    await t.c.raiseCards(WS.id);
    await t.pick(WS.id, 'sentry', 'Not this one');
    assert.equal(getSourceByKind(WS.id, 'sentry')!.status, 'declined');
    // The detector runs again over a repo that still has Sentry: the row keeps its status and no card comes.
    fs.writeFileSync(path.join(root, 'package.json'), JSON.stringify({ dependencies: { '@sentry/nextjs': '1' } }));
    const t2 = rig({ detect: (ws) => void syncDetectedSources(ws.id, ws.root!) });
    await t2.c.rescan(WS.id);
    assert.equal(getSourceByKind(WS.id, 'sentry')!.status, 'declined');
    assert.equal(t2.bodies.length, 0);
    assert.ok(t.events.some((e) => e.type === 'prodwatch'));
  });

  it('undecline puts it back to detected and raises the card again', async () => {
    const s = source('sentry');
    const t = rig();
    await t.c.raiseCards(WS.id);
    await t.pick(WS.id, 'sentry', 'Not this one');
    const back = await t.c.undecline(s.id);
    assert.equal(back.status, 'detected');
    assert.equal(t.bodies.length, 2);
    await assert.rejects(t.c.undecline(s.id), /not declined/);
  });

  it('rescan on a fixture repo creates the source and its card', async () => {
    fs.writeFileSync(path.join(root, 'package.json'), JSON.stringify({ dependencies: { '@sentry/nextjs': '1', 'posthog-js': '1' } }));
    const t = rig({ detect: (ws) => void syncDetectedSources(ws.id, ws.root!) });
    const out = await t.c.rescan(WS.id);
    assert.deepEqual(out.map((s) => s.kind).sort(), ['posthog', 'sentry']);
    assert.equal(t.bodies.length, 2);
  });
});

describe('connecting', () => {
  it('Composio already connected: marked connected with {via: composio, ref}', async () => {
    const s = source('sentry');
    const t = rig();
    t.composio.connected = true;
    await t.c.raiseCards(WS.id);
    await t.pick(WS.id, 'sentry', 'Connect');
    const now = getSource(s.id)!;
    assert.equal(now.status, 'connected');
    assert.deepEqual(now.connection, { via: 'composio', ref: 'sentry' });
    assert.equal(t.resolved.length, 1, 'the card is taken off Needs-you');
    const r = resolveConnection(now, { composio: { execute: async (slug) => ({ slug }) as never } });
    assert.equal(r?.via, 'composio');
    if (r?.via === 'composio') {
      assert.deepEqual(await r.execute('SENTRY_LIST_ISSUES', {}), { slug: 'SENTRY_LIST_ISSUES' });
      await assert.rejects(r.execute('SENTRY_DELETE_PROJECT', {}), /read-only/);
    }
  });

  it('Composio not connected: the route answers the sign-in link', async () => {
    const s = source('vercel');
    const t = rig();
    const out = await t.c.connect(s.id, 'composio');
    assert.equal(out.connected, false);
    assert.equal(out.link, 'https://connect.composio.dev/link/vercel');
    assert.equal(getSource(s.id)!.status, 'detected');
  });

  it('API key path: a request_secret into the data dir, then connected, value read only through resolveConnection', async () => {
    const s = source('sentry');
    const t = rig({ keyValue: undefined });
    // No Composio account here: Connect on the card goes straight to the key.
    const noComposio = rig({ composio: { key: () => null, isConnected: async () => false, connect: async () => '' }, keyValue: undefined, secretRequests: t.secrets });
    const out = await noComposio.c.connect(s.id, 'auto');
    assert.equal(out.connected, false);
    assert.equal(out.secretRequests?.length, 1);
    assert.equal(out.secretRequests![0]!.name, 'SENTRY_AUTH_TOKEN');
    // A second Connect while it's open answers the same request.
    assert.deepEqual((await noComposio.c.connect(s.id, 'secret')).secretRequests, out.secretRequests);
    const req = t.secrets.get(out.secretRequests![0]!.id)!;
    assert.ok(req.target.startsWith(fs.realpathSync(process.env.SHEPHRD_DATA_DIR!)) || req.target.startsWith(process.env.SHEPHRD_DATA_DIR!));
    await t.secrets.answer(req.id, { value: SECRET });
    for (let i = 0; i < 50 && getSource(s.id)!.status !== 'connected'; i++) await new Promise((r) => setTimeout(r, 20));
    const now = getSource(s.id)!;
    assert.equal(now.status, 'connected');
    assert.deepEqual(now.connection, { via: 'secret', ref: 'prodwatch-sentry' });
    const r = resolveConnection(now);
    assert.equal(r?.via, 'secret');
    if (r?.via === 'secret') {
      assert.equal(r.secret('prodwatch-sentry'), SECRET);
      assert.throws(() => r.secret('prodwatch-vercel'), /does not use/);
    }
    // Security: the value is nowhere a card, a row, an event or an audit row could carry it.
    const blobs = [
      JSON.stringify(t.bodies),
      JSON.stringify(noComposio.bodies),
      JSON.stringify(listSources()),
      JSON.stringify(noComposio.events),
      JSON.stringify(await listActions(500)),
      JSON.stringify(db.prepare(`SELECT * FROM prodwatch_cards`).all()),
      JSON.stringify(t.secrets.forWorkspace(WS.id)),
    ];
    for (const b of blobs) assert.ok(!b.includes(SECRET));
  });

  it('a key that is already saved connects at once', async () => {
    const s = source('datadog');
    const t = rig();
    t.keys.set('prodwatch-datadog-api', 'a');
    const out1 = await t.c.connect(s.id, 'secret');
    assert.equal(out1.secretRequests?.length, 1, 'only the app key is missing');
    assert.equal(out1.secretRequests![0]!.name, 'DD_APP_KEY');
  });

  it('local source connects without a key', async () => {
    const s = source('shephrd-journal');
    const t = rig();
    assert.equal((await t.c.connect(s.id, 'secret')).source.connection?.via, 'local');
  });

  it('disconnect goes back to detected and forgets the connection, keeping the key', async () => {
    const s = source('sentry', { status: 'connected', connection: { via: 'secret', ref: 'prodwatch-sentry' }, cursor: 'c', baseline: { a: 1 } });
    const t = rig();
    t.keys.set('prodwatch-sentry', SECRET);
    const back = await t.c.disconnect(s.id);
    assert.equal(back.status, 'detected');
    assert.equal(back.connection, null);
    assert.equal(back.cursor, null);
    assert.equal(t.keys.get('prodwatch-sentry'), SECRET);
    await assert.rejects(t.c.disconnect(s.id), /not connected/);
  });

  it('audits connect, decline, undecline and disconnect', async () => {
    const s = source('axiom');
    const t = rig();
    t.keys.set('prodwatch-axiom', 'k');
    await t.c.connect(s.id, 'secret');
    await t.c.disconnect(s.id);
    await t.c.decline(s.id);
    await t.c.undecline(s.id);
    const rows = (await listActions(500)).filter((r) => r.who === 'prodwatch' && r.target === `${WS.id}:axiom`);
    for (const what of ['connect', 'disconnect', 'decline', 'undecline']) assert.ok(rows.some((r) => r.what === what && r.outcome === 'ok'), what);
  });
});

describe('14-day nudge', () => {
  const T0 = 1_000_000_000_000;
  it('is due 14 days after the card (or detection), at most once per 14 days, never for others', () => {
    const s = source('sentry', { createdAt: T0 });
    assert.equal(nudgeDue(s, T0 + NUDGE_EVERY_MS - 1), false);
    assert.equal(nudgeDue(s, T0 + NUDGE_EVERY_MS), true);
    markNudged(s.id, T0 + NUDGE_EVERY_MS);
    assert.equal(nudgeDue(s, T0 + NUDGE_EVERY_MS + 1000), false);
    assert.equal(nudgeDue(s, T0 + 2 * NUDGE_EVERY_MS - 1), false);
    assert.equal(nudgeDue(s, T0 + 2 * NUDGE_EVERY_MS), true);
    for (const status of ['declined', 'connected', 'error'] as const) assert.equal(nudgeDue({ ...s, status }, T0 + 99 * NUDGE_EVERY_MS), false);
  });
});

describe('routes', () => {
  let server: http.Server;
  let port: number;
  let t: Rig;
  const call = (method: string, p: string, body?: unknown): Promise<{ status: number; body: any }> =>
    new Promise((resolve, reject) => {
      const data = body === undefined ? undefined : JSON.stringify(body);
      const req = http.request(
        { host: '127.0.0.1', port, method, path: p, headers: { host: `127.0.0.1:${port}`, 'X-Shephrd': '1', ...(data ? { 'content-type': 'application/json', 'content-length': Buffer.byteLength(data) } : {}) } },
        (res) => {
          let raw = '';
          res.on('data', (c) => (raw += c));
          res.on('end', () => resolve({ status: res.statusCode ?? 0, body: raw ? JSON.parse(raw) : null }));
        },
      );
      req.on('error', reject);
      if (data) req.write(data);
      req.end();
    });
  before(async () => {
    t = rig();
    const app = express();
    app.use(express.json());
    app.use('/api', localOnly, prodwatchConnectRouter(t.c, (id) => id === WS.id));
    server = http.createServer(app);
    await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
    port = (server.address() as AddressInfo).port;
  });
  after(() => void server.close());

  it('lists, declines, undeclines and validates', async () => {
    const s = source('cloudflare');
    assert.equal((await call('GET', `/api/workspaces/${WS.id}/datasources`)).body.length, 1);
    assert.equal((await call('GET', '/api/workspaces/nope/datasources')).status, 404);
    assert.equal((await call('POST', `/api/datasources/${s.id}/decline`)).body.status, 'declined');
    assert.equal((await call('POST', `/api/datasources/${s.id}/undecline`)).body.status, 'detected');
    assert.equal((await call('POST', `/api/datasources/${s.id}/connect`, { via: 'nope' })).status, 400);
    assert.equal((await call('POST', `/api/datasources/ds_missing/decline`)).status, 404);
    assert.equal((await call('POST', `/api/datasources/${s.id}/disconnect`)).status, 409);
    assert.equal((await call('POST', `/api/workspaces/${WS.id}/datasources/rescan`)).status, 200);
  });
});
