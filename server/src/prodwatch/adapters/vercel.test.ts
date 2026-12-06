import '../test-isolate.ts';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import type { DataSource } from '@shephrd/shared';
import type { ResolvedConnection } from '../connect.ts';
import { COMPOSIO_SLUGS, composioRead, createVercelAdapter, type FetchLike, type VercelScanResult } from './vercel.ts';
import { loadAdapters } from './registry.ts';

const here = path.dirname(fileURLToPath(import.meta.url));
const FIXTURE = fs.readFileSync(path.join(here, 'fixtures', 'vercel', 'deployments.json'), 'utf8');
const NOW = 1796465000000;
const TOKEN = 'vcl_FAKE_test_token_Zx81qLmn4412';
const src = { id: 's', workspaceId: 'w', kind: 'vercel', status: 'connected', evidence: ['vercel.json', 'projectId prj_abc123'], connection: { via: 'secret', ref: 'prodwatch-vercel' } } as unknown as DataSource;

const secretConn: ResolvedConnection = { via: 'secret', ids: ['prodwatch-vercel'], secret: () => TOKEN };
const reply = (status: number, body: string, headers: Record<string, string> = {}) => ({
  status,
  ok: status >= 200 && status < 300,
  headers: { get: (n: string) => headers[n.toLowerCase()] ?? null },
  json: async () => JSON.parse(body) as unknown,
});

function make(body = FIXTURE, status = 200, extra: Parameters<typeof createVercelAdapter>[0] = {}) {
  const urls: { url: string; auth: string }[] = [];
  const fetch: FetchLike = async (url, init) => (urls.push({ url, auth: init.headers.Authorization! }), reply(status, body, status === 429 ? { 'retry-after': '120' } : {}));
  return { adapter: createVercelAdapter({ fetch, resolve: () => secretConn, ...extra }), urls };
}

test('a failed deploy raises once, as a crash-class failed-deploy, with redacted fenced-safe evidence', async () => {
  const { adapter, urls } = make();
  const res = (await adapter.scan({ source: src, cursor: null, now: NOW })) as VercelScanResult;
  assert.equal(res.signals.length, 1);
  const s = res.signals[0]!;
  assert.equal(s.kind, 'failed-deploy');
  assert.equal(s.crash, true);
  assert.equal(s.severity, 'high');
  assert.equal(s.signature, 'failed deploy: shop-web (production) BUILD_FAILED');
  assert.equal(res.errorCount, 0);
  assert.match(urls[0]!.url, /^https:\/\/api\.vercel\.com\/v6\/deployments\?/);
  assert.match(urls[0]!.url, /projectId=prj_abc123/);
  assert.match(urls[0]!.url, new RegExp(`since=${NOW - 3600_000}`));
  assert.equal(urls[0]!.auth, `Bearer ${TOKEN}`);
  const ev = s.evidence[0]!;
  assert.ok(ev.length <= 300);
  assert.ok(!ev.includes('`') && !ev.includes('\n'));
  assert.ok(!ev.includes('vcl_FAKE_fixture_token'), 'a token in a commit message is redacted');
  assert.match(ev, /commit: fix: checkout/);
});

test('deploy signals carry time + sha for finished deployments only; non-sha meta is dropped', async () => {
  const { adapter } = make();
  const res = (await adapter.scan({ source: src, cursor: null, now: NOW })) as VercelScanResult;
  assert.deepEqual(
    res.deploys.map((d) => [d.id, d.at, d.sha, d.state, d.target]),
    [
      ['dpl_canceled', 1796464200000, null, 'CANCELED', null],
      ['dpl_fail1', 1796464500000, 'deadbeefdeadbeefdeadbeefdeadbeefdeadbeef', 'ERROR', 'production'],
      ['dpl_ok2', 1796464800000, 'a1b2c3d4e5f60718293a4b5c6d7e8f9012345678', 'READY', 'production'],
    ],
  );
});

test('a rescan with the cursor never re-raises a deploy; a deploy that was building is raised when it fails', async () => {
  const first = make();
  const r1 = (await first.adapter.scan({ source: src, cursor: null, now: NOW })) as VercelScanResult;
  assert.equal(r1.signals.length, 1);
  const cur = JSON.parse(r1.cursor!) as { t: number };
  assert.equal(cur.t, 1796464900000 - 1, 'resumes from the deployment still building');

  const r2 = (await first.adapter.scan({ source: src, cursor: r1.cursor, now: NOW + 300_000 })) as VercelScanResult;
  assert.deepEqual(r2.signals, []);
  assert.deepEqual(r2.deploys, []);
  assert.match(first.urls[1]!.url, new RegExp(`since=${cur.t}`));

  const failedNow = JSON.stringify({ deployments: [...JSON.parse(FIXTURE).deployments.slice(0, 3), { uid: 'dpl_building', name: 'shop-web', created: 1796464900000, state: 'ERROR', target: 'preview', errorCode: 'BUILD_FAILED' }] });
  const later = make(failedNow);
  const r3 = (await later.adapter.scan({ source: src, cursor: r2.cursor, now: NOW + 600_000 })) as VercelScanResult;
  assert.equal(r3.signals.length, 1);
  assert.equal(r3.signals[0]!.severity, 'medium');
  const r4 = (await later.adapter.scan({ source: src, cursor: r3.cursor, now: NOW + 900_000 })) as VercelScanResult;
  assert.deepEqual(r4.signals, []);
});

test('429 backs off exponentially (Retry-After honoured) with no call during the wait', async () => {
  let t = NOW;
  const limited = make('{}', 429, { now: () => t });
  await assert.rejects(limited.adapter.scan({ source: src, cursor: null, now: t }), /Vercel API 429 \(rate limited\)/);
  assert.equal(limited.urls.length, 1);
  t += 60_000;
  await assert.rejects(limited.adapter.scan({ source: src, cursor: null, now: t }), /backing off/);
  assert.equal(limited.urls.length, 1, 'no call while backing off');
  t += 5 * 60_000;
  await assert.rejects(limited.adapter.scan({ source: src, cursor: null, now: t }), /429/);
  assert.equal(limited.urls.length, 2);
  // the second failure doubles the 5 min base to 10 min
  t += 9 * 60_000;
  await assert.rejects(limited.adapter.scan({ source: src, cursor: null, now: t }), /backing off/);
  assert.equal(limited.urls.length, 2);
});

test('a 5xx backs off too, and the per-day call cap stops calls until the next day', async () => {
  const bad = make('{}', 503);
  await assert.rejects(bad.adapter.scan({ source: src, cursor: null, now: NOW }), /Vercel API 503/);

  const capped = make(FIXTURE, 200, { callsPerDay: 2 });
  await capped.adapter.scan({ source: src, cursor: null, now: NOW });
  await capped.adapter.scan({ source: src, cursor: null, now: NOW + 300_000 });
  await assert.rejects(capped.adapter.scan({ source: src, cursor: null, now: NOW + 600_000 }), /daily call cap \(2\)/);
  assert.equal(capped.urls.length, 2);
  await capped.adapter.scan({ source: src, cursor: null, now: NOW + 86_400_000 });
  assert.equal(capped.urls.length, 3);
});

test('the token never appears in evidence, errors, query output or logs', async () => {
  const logs: string[] = [];
  const orig = { log: console.log, error: console.error, warn: console.warn };
  for (const k of ['log', 'error', 'warn'] as const) console[k] = (...a: unknown[]) => void logs.push(a.join(' '));
  try {
    const leaky = JSON.stringify({ deployments: [{ uid: 'd1', name: 'w', created: NOW - 1000, state: 'ERROR', errorMessage: `auth ${TOKEN} failed`, meta: { githubCommitMessage: `x ${TOKEN}` } }] });
    const ok = make(leaky);
    const res = await ok.adapter.scan({ source: src, cursor: null, now: NOW });
    const lines = await ok.adapter.query!({ source: src, now: NOW, sinceMinutes: 60, limit: 10 });
    const seen = [JSON.stringify(res), ...lines];

    const throwing = createVercelAdapter({ resolve: () => secretConn, fetch: async () => { throw new Error(`connect failed with Bearer ${TOKEN}`); } });
    seen.push(await throwing.scan({ source: src, cursor: null, now: NOW }).then(() => '', (e: Error) => e.message));
    for (const bad of [make('{}', 401), make('{}', 429)]) seen.push(await bad.adapter.scan({ source: src, cursor: null, now: NOW }).then(() => '', (e: Error) => e.message));
    for (const text of [...seen, ...logs]) assert.ok(!text.includes(TOKEN), text);
    assert.ok(seen.some((t) => t.includes('[redacted]')));
  } finally {
    Object.assign(console, orig);
  }
});

test('the Composio path refuses a slug outside the allowlist, and the allowed slug is read-only', async () => {
  const run: string[] = [];
  const conn = { via: 'composio', toolkit: 'vercel', execute: async (slug: string) => (run.push(slug), { data: { deployments: [] } }) } as ResolvedConnection & { via: 'composio' };
  for (const slug of ['VERCEL_CREATE_DEPLOYMENT', 'VERCEL_DELETE_PROJECT', 'VERCEL_GET_PROJECT', 'GMAIL_FETCH_EMAILS']) {
    await assert.rejects(composioRead(conn, slug, {}), /does not call/);
  }
  assert.deepEqual(run, []);
  await composioRead(conn, COMPOSIO_SLUGS[0]!, {});
  assert.deepEqual(run, [COMPOSIO_SLUGS[0]]);

  const body = { data: { deployments: (JSON.parse(FIXTURE) as { deployments: unknown[] }).deployments } };
  const ran: string[] = [];
  const live = { via: 'composio', toolkit: 'vercel', execute: async (slug: string) => (ran.push(slug), body) } as unknown as ResolvedConnection;
  const viaComposio = createVercelAdapter({ resolve: () => live });
  const res = await viaComposio.scan({ source: src, cursor: null, now: NOW });
  assert.equal(res.signals.length, 1);
  assert.deepEqual(ran, [COMPOSIO_SLUGS[0]]);
});

test('query() returns redacted, capped, filtered one-line text; limit applies', async () => {
  const { adapter } = make();
  const all = await adapter.query!({ source: src, now: NOW, sinceMinutes: 60, limit: 50 });
  assert.equal(all.length, 4);
  for (const l of all) assert.ok(l.length <= 330 && !l.includes('\n') && !l.includes('vcl_FAKE_fixture_token'));
  const failed = await adapter.query!({ source: src, now: NOW, sinceMinutes: 60, limit: 50, query: 'BUILD_FAILED' });
  assert.equal(failed.length, 1);
  assert.equal((await adapter.query!({ source: src, now: NOW, sinceMinutes: 60, limit: 2 })).length, 2);
});

test('not connected: no call; the registry loads the adapter', async () => {
  const none = createVercelAdapter({ resolve: () => null, fetch: async () => { throw new Error('must not call'); } });
  await assert.rejects(none.scan({ source: src, cursor: null, now: NOW }), /not connected/);
  const reg = await loadAdapters();
  assert.equal(reg.get('vercel')?.minIntervalMs, 5 * 60_000);
});
