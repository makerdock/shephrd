import '../test-isolate.ts';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import type { DataSource } from '@shephrd/shared';
import type { ResolvedConnection } from '../connect.ts';
import { loadAdapters } from './registry.ts';
import { CALLS_PER_DAY, COMPOSIO_READ_SLUGS, COMPOSIO_SLUGS_VERIFIED, createSentryAdapter } from './sentry.ts';

const here = path.dirname(fileURLToPath(import.meta.url));
const fx = (name: string): unknown => JSON.parse(fs.readFileSync(path.join(here, 'fixtures', 'sentry', name), 'utf8'));
const T0 = Date.parse('2026-12-05T10:00:00Z');
const MIN = 60_000;
const TOKEN = 'sntrys_FAKEauthtoken0123456789';
const src = { id: 's1', workspaceId: 'w', kind: 'sentry', status: 'connected', cursor: null } as DataSource;

interface Script {
  issues: unknown;
  sessions?: unknown;
  status?: number;
  headers?: Record<string, string>;
}

/** A recorded fake of the Sentry API: no network. Records every URL and Authorization header it was called with. */
function fake(script: () => Script) {
  const urls: string[] = [];
  const auth: (string | undefined)[] = [];
  const f = async (url: string, init: { headers: Record<string, string> }) => {
    urls.push(url);
    auth.push(init.headers.Authorization);
    const s = script();
    const status = s.status ?? 200;
    const body = url.includes('/sessions/') ? (s.sessions ?? { detail: 'no release health' }) : url.includes('/issues/') ? s.issues : fx('orgs.json');
    return {
      status: url.includes('/sessions/') && !s.sessions ? 404 : status,
      ok: status < 400 && !(url.includes('/sessions/') && !s.sessions),
      headers: { get: (n: string) => s.headers?.[n.toLowerCase()] ?? null },
      json: async () => body,
    };
  };
  return { f, urls, auth };
}

const secretConn = (): ResolvedConnection => ({ via: 'secret', ids: ['prodwatch-sentry'], secret: () => TOKEN });
const adapterFor = (f: ReturnType<typeof fake>['f'], conn: () => ResolvedConnection | null = secretConn) => createSentryAdapter({ fetch: f as never, connection: () => conn(), composioVerified: true });
const scan = (a: ReturnType<typeof createSentryAdapter>, cursor: string | null, now: number) => a.scan({ source: src, cursor, now });

test('a new group raises once and a rescan does not raise it again', async () => {
  let page: unknown = fx('issues-first.json');
  const { f } = fake(() => ({ issues: page }));
  const a = adapterFor(f);
  const first = await scan(a, null, T0);
  assert.deepEqual(first.signals, [], 'the issues that were already there are baseline, not new');
  assert.equal(first.errorCount, 0);

  page = fx('issues-new.json');
  const second = await scan(a, first.cursor, T0 + 10 * MIN);
  assert.equal(second.signals.length, 1);
  const [g] = second.signals;
  assert.equal(g!.kind, 'new-error-group');
  assert.equal(g!.crash, true, 'unhandled/fatal is a crash group, allowed through baseline learning');
  assert.equal(g!.severity, 'high');
  assert.equal(second.errorCount, 4);
  assert.match(g!.signature, /^Error: charge failed for card <n> with OPENAI_API_KEY=sk-…\[redacted\] \| at charge \(pay\.ts\)$/);

  const third = await scan(a, second.cursor, T0 + 20 * MIN);
  assert.deepEqual(third.signals, [], 'same page, same cursor: nothing new');
  assert.equal(third.errorCount, 0);
  const fourth = await scan(a, null, T0 + 30 * MIN);
  assert.equal(fourth.signals.filter((s) => s.kind === 'new-error-group').length, 1, 'a lost cursor re-raises it only as a candidate: the scanner dedupes by fingerprint');
});

test('a spike on one issue raises a spike signal; a quiet hour does not', async () => {
  let page: unknown = fx('issues-first.json');
  const { f } = fake(() => ({ issues: page }));
  const a = adapterFor(f);
  const first = await scan(a, null, T0);

  page = fx('issues-quiet.json');
  const quiet = await scan(a, first.cursor, T0 + 10 * MIN);
  assert.deepEqual(quiet.signals, []);
  assert.equal(quiet.errorCount, 3, 'the quiet hour still feeds the baseline');

  page = fx('issues-spike.json');
  const spike = await scan(a, first.cursor, T0 + 10 * MIN);
  assert.equal(spike.signals.length, 1);
  assert.equal(spike.signals[0]!.kind, 'error-spike');
  assert.equal(spike.signals[0]!.count, 60);
  assert.equal(spike.errorCount, 60, 'the scanner gets the events since the last scan for its hourly baseline');
  assert.match(spike.signals[0]!.evidence.join('\n'), /60 events this hour/);
});

test('a crash-free rate drop is a signal when release health exists, and not an error when it does not', async () => {
  const issues = fx('issues-first.json');
  const drop = adapterFor(fake(() => ({ issues, sessions: fx('sessions-drop.json') })).f);
  const res = await scan(drop, null, T0);
  const d = res.signals.find((s) => s.kind === 'crash-free-drop')!;
  assert.match(d.evidence[0]!, /95\.00%.*99\.80%/);

  const ok = adapterFor(fake(() => ({ issues, sessions: fx('sessions-ok.json') })).f);
  assert.deepEqual((await scan(ok, null, T0)).signals, []);
  const none = adapterFor(fake(() => ({ issues })).f);
  assert.deepEqual((await scan(none, null, T0)).signals, [], 'no release health: the 404 is not a failure');
});

test('429 backs off with Retry-After and exponentially, and recovers', async () => {
  let status = 429;
  const { f, urls } = fake(() => ({ issues: fx('issues-first.json'), status, headers: { 'retry-after': '60' } }));
  const a = adapterFor(f);
  await assert.rejects(scan(a, null, T0), /answered 429/);
  const used = urls.length;
  await assert.rejects(scan(a, null, T0 + 5 * MIN), /backing off/);
  assert.equal(urls.length, used, 'no call while backing off');
  await assert.rejects(scan(a, null, T0 + 11 * MIN), /answered 429/);
  assert.ok(urls.length > used, 'the first window (10 min) passed: it tried again');
  await assert.rejects(scan(a, null, T0 + 30 * MIN), /backing off/, 'the second failure waits 20 minutes, not 10');
  status = 200;
  const res = await scan(a, null, T0 + 32 * MIN);
  assert.equal(res.errorCount, 0);
  status = 503;
  await assert.rejects(scan(a, null, T0 + 60 * MIN), /answered 503/);
  await assert.rejects(scan(a, null, T0 + 65 * MIN), /backing off/);
});

test('a per-day call cap stops the adapter, and the next day resets it', async () => {
  const { f, urls } = fake(() => ({ issues: [] }));
  const a = adapterFor(f);
  const day = Math.floor(T0 / 86_400_000) * 86_400_000;
  let cursor: string | null = null;
  let scans = 0;
  await assert.rejects(async () => {
    for (; scans < 1000; scans++) cursor = (await scan(a, cursor, day + 1000 + scans)).cursor;
  }, /call cap/);
  assert.equal(urls.length, CALLS_PER_DAY, 'exactly the cap, never over');
  await scan(a, cursor, day + 86_400_000 + 1000);
  assert.ok(urls.length > CALLS_PER_DAY);
});

const FAKES = ['sk-live-FAKEfakeFAKE123456', 'abcDEF123456tokenvalue', 'ghp_FAKEghpTOKEN0123456789abcdefghijkl', TOKEN];

test('no fake token or secret reaches evidence, results, errors, logs or query output; the token only rides the header', async () => {
  const logs: string[] = [];
  const { log, error, warn } = console;
  console.log = console.error = console.warn = (...x: unknown[]) => void logs.push(x.join(' '));
  try {
    let page: unknown = fx('issues-first.json');
    const { f, auth, urls } = fake(() => ({ issues: page }));
    const a = adapterFor(f);
    const first = await scan(a, null, T0);
    page = fx('issues-new.json');
    const res = await scan(a, first.cursor, T0 + 10 * MIN);
    const lines = await a.query!({ source: src, now: T0, sinceMinutes: 60, limit: 50 });
    const failing = adapterFor(fake(() => ({ issues: [], status: 500 })).f);
    const err = await scan(failing, null, T0).catch((e: Error) => e.message);

    const everything = JSON.stringify({ res, first, lines, err, logs, urls });
    for (const s of FAKES) assert.ok(!everything.includes(s), `leaked ${s}`);
    assert.match(everything, /OPENAI_API_KEY=sk-…\[redacted\]/);
    assert.ok(auth.every((h) => h === `Bearer ${TOKEN}`), 'the token goes in the Authorization header');
    assert.ok(urls.every((u) => u.startsWith('https://sentry.io/api/0/')), 'one fixed host');
    for (const s of res.signals) for (const e of s.evidence) assert.ok(e.length <= 400);
  } finally {
    Object.assign(console, { log, error, warn });
  }
});

test('evidence carries the title, culprit, top frame, counts and release, capped', async () => {
  const long = (fx('issues-new.json') as { title: string }[]).map((i, n) => (n === 0 ? { ...i, title: `Error: ${'x'.repeat(5000)}`, culprit: 'y'.repeat(5000) } : i));
  const { f } = fake(() => ({ issues: long }));
  const a = adapterFor(f);
  const first = await scan(a, JSON.stringify({ org: 'acme', maxId: 1002, counts: {} }), T0);
  const g = first.signals[0]!;
  assert.ok(g.evidence[0]!.length <= 200);
  assert.ok(g.evidence[1]!.length <= 400);
  const full = (await scan(adapterFor(fake(() => ({ issues: fx('issues-new.json') })).f), JSON.stringify({ org: 'acme', maxId: 1002, counts: {} }), T0)).signals[0]!;
  assert.match(full.evidence[1]!, /culprit: app\/api\/pay\.ts in charge Authorization: Bearer \[redacted\]; top frame: charge in app\/api\/pay\.ts; events: 4, users: 3, level: fatal; release: web@1\.4\.2/);
});

test('the Composio path only runs read-only allowlisted slugs', async () => {
  const ran: string[] = [];
  const conn: ResolvedConnection = {
    via: 'composio',
    toolkit: 'sentry',
    execute: (async (slug: string) => {
      ran.push(slug);
      if (slug === 'SENTRY_LIST_YOUR_ORGANIZATIONS') return { successful: true, data: { details: fx('orgs.json') } };
      if (slug === 'SENTRY_LIST_AN_ORGANIZATIONS_ISSUES') return { successful: true, data: { details: fx('issues-new.json') } };
      throw new Error(`unexpected ${slug}`);
    }) as never,
  };
  const a = adapterFor(fake(() => ({ issues: [] })).f, () => conn);
  const res = await scan(a, JSON.stringify({ org: 'acme', maxId: 1002, counts: {} }), T0);
  assert.equal(res.signals.length, 1);
  assert.deepEqual([...new Set(ran)], ['SENTRY_LIST_AN_ORGANIZATIONS_ISSUES']);
  for (const slug of COMPOSIO_READ_SLUGS) assert.ok(!/_(CREATE|DELETE|UPDATE|RESOLVE)_/.test(slug), slug);
  assert.ok(!COMPOSIO_READ_SLUGS.has('SENTRY_UPDATE_AN_ISSUE'));
});

test('the Composio path is off while its slugs are unverified', async () => {
  assert.equal(COMPOSIO_SLUGS_VERIFIED, false);
  const conn: ResolvedConnection = { via: 'composio', toolkit: 'sentry', execute: (async () => assert.fail('called Composio')) as never };
  const a = createSentryAdapter({ fetch: (async () => assert.fail('fetched')) as never, connection: () => conn });
  await assert.rejects(scan(a, null, T0), /not verified/);
});

test('a non-allowlisted slug is refused before Composio is called', async () => {
  // The adapter's `get` is the only caller: prove by making the connection fail the test if it is reached with a write slug.
  const real = await import('../connect.ts');
  const conn = real.resolveConnection(
    { ...src, connection: { via: 'composio', ref: 'sentry' } } as DataSource,
    { composio: { execute: (async () => assert.fail('executed')) as never } },
  )!;
  assert.equal(conn.via, 'composio');
  await assert.rejects((conn as Extract<ResolvedConnection, { via: 'composio' }>).execute('SENTRY_DELETE_AN_ISSUE', {}), /read-only/);
  assert.ok(![...COMPOSIO_READ_SLUGS].some((s) => /DELETE|UPDATE|CREATE/.test(s)));
});

test('query() returns redacted, capped text and filters through Sentry search', async () => {
  const { f, urls } = fake(() => ({ issues: fx('issues-new.json') }));
  const a = adapterFor(f);
  const lines = await a.query!({ source: src, now: T0, query: 'charge failed\nis:resolved', sinceMinutes: 90, limit: 2 });
  assert.equal(lines.length, 2);
  for (const l of lines) assert.ok(l.length <= 400);
  assert.match(lines[0]!, /^WEB-1003: Error: charge failed/);
  const issuesUrl = urls.find((u) => u.includes('/issues/'))!;
  assert.match(issuesUrl, /statsPeriod=2h/);
  assert.ok(!issuesUrl.includes('\n'));
  for (const s of FAKES) assert.ok(!lines.join('').includes(s));
});

test('an unconnected source is an error, and the registry loads the adapter', async () => {
  const a = adapterFor(fake(() => ({ issues: [] })).f, () => null);
  await assert.rejects(scan(a, null, T0), /not connected/);
  assert.equal((await loadAdapters()).get('sentry')?.kind, 'sentry');
});
