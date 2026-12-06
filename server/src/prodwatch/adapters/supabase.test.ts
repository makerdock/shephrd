import '../test-isolate.ts';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import type { DataSource } from '@shephrd/shared';
import { allowHost, cleanText } from '../adapter-kit.ts';
import type { ResolvedConnection } from '../connect.ts';
import { loadAdapters } from './registry.ts';
import { CALLS_PER_DAY, COMPOSIO_SLUGS_VERIFIED, createSupabaseAdapter, refFromEvidence } from './supabase.ts';

const here = path.dirname(fileURLToPath(import.meta.url));
const fx = (name: string): any => JSON.parse(fs.readFileSync(path.join(here, 'fixtures', 'supabase', `${name}.json`), 'utf8'));
const T0 = Date.parse('2026-12-05T10:00:00Z');
const MIN = 60_000;
const TOKEN = 'supabase-literal-token-7f3a9c21d4e8';
const REF = 'abcdefghijklmnopqrst';
const src = { id: 's1', workspaceId: 'w', kind: 'supabase', status: 'connected', cursor: null, evidence: [`${REF}.supabase.co`] } as unknown as DataSource;
const srcNoRef = { ...src, evidence: ['package.json: @supabase/supabase-js'] } as DataSource;

interface Pages {
  api?: unknown;
  postgres?: unknown;
  function?: unknown;
  status?: number;
  headers?: Record<string, string>;
  projects?: unknown;
}

/** A recorded fake of the Management API: no network. Answers by the logs table named in the SQL. */
function fake(script: () => Pages) {
  const urls: string[] = [];
  const auth: (string | undefined)[] = [];
  const f = async (url: string, init: { headers: Record<string, string>; method: string; redirect: string }) => {
    urls.push(url);
    auth.push(init.headers.Authorization);
    assert.equal(init.method, 'GET');
    assert.equal(init.redirect, 'error');
    const s = script();
    const sql = new URL(url).searchParams.get('sql') ?? '';
    const body = !sql ? (s.projects ?? fx('projects')) : sql.includes('edge_logs') ? (s.api ?? fx('empty')) : sql.includes('postgres_logs') ? (s.postgres ?? fx('empty')) : (s.function ?? fx('empty'));
    const status = s.status ?? 200;
    return { status, ok: status < 400, headers: { get: (n: string) => s.headers?.[n.toLowerCase()] ?? null }, json: async () => body };
  };
  return { f, urls, auth };
}

const secretConn = (): ResolvedConnection => ({ via: 'secret', ids: ['prodwatch-supabase'], secret: () => TOKEN });
const adapterFor = (f: ReturnType<typeof fake>['f'], conn: () => ResolvedConnection | null = secretConn) => createSupabaseAdapter({ fetch: f as never, connection: () => conn() });
const scan = (a: ReturnType<typeof createSupabaseAdapter>, cursor: string | null, now: number, source: DataSource = src) => a.scan({ source, cursor, now });
const firstPages = (): Pages => ({ api: fx('edge-first'), postgres: fx('postgres-first'), function: fx('function-first') });
const newPages = (): Pages => ({ api: fx('edge-first'), postgres: fx('postgres-new'), function: fx('function-new') });

test('a new group raises once and a rescan does not raise it again', async () => {
  let pages = firstPages();
  const { f } = fake(() => pages);
  const a = adapterFor(f);
  const first = await scan(a, null, T0);
  assert.deepEqual(first.signals, [], 'what is already in the logs is learned, not raised');
  assert.equal(first.errorCount, 3, 'but it feeds the scanner baseline');

  pages = newPages();
  const second = await scan(a, first.cursor, T0 + 15 * MIN);
  assert.equal(second.signals.length, 2);
  const pg = second.signals.find((s) => s.signature.startsWith('postgres:'))!;
  assert.equal(pg.kind, 'new-error-group');
  assert.equal(pg.crash, true, 'a Postgres FATAL is a crash group');
  assert.equal(pg.severity, 'high');
  assert.equal(pg.count, 2, 'two lines, one group: client address and user are normalised away');
  assert.equal(pg.signature, 'postgres: FATAL: remaining connection slots are reserved for non-replication superuser connections (client [ip], user [email], [ip])');
  const fn = second.signals.find((s) => s.signature.startsWith('function:'))!;
  assert.equal(fn.kind, 'new-error-group');
  assert.ok(!fn.crash);
  assert.equal(second.errorCount, 3);

  const third = await scan(a, second.cursor, T0 + 30 * MIN);
  assert.deepEqual(third.signals, [], 'same logs, same cursor: nothing is raised again');
  assert.equal(third.errorCount, 0);
  const lost = await scan(a, null, T0 + 45 * MIN);
  assert.deepEqual(lost.signals, [], 'a lost cursor only relearns; the scanner dedupes by fingerprint anyway');
});

test('a spike raises a spike signal; a quiet hour does not', async () => {
  const pages: Pages = { api: fx('edge-first') };
  const { f } = fake(() => pages);
  const a = adapterFor(f);
  const learned = await scan(a, null, T0);
  const cur = JSON.parse(learned.cursor!);
  const hour = Math.floor(T0 / 3_600_000);
  cur.started = T0 - 5 * 3_600_000;
  cur.hours.api = { [hour - 1]: 3, [hour - 2]: 2, [hour - 3]: 2, [hour - 4]: 2 };
  const cursor = JSON.stringify(cur);

  pages.api = fx('edge-quiet');
  const quiet = await scan(a, cursor, T0 + 15 * MIN);
  assert.deepEqual(quiet.signals, []);
  assert.equal(quiet.errorCount, 3, 'the quiet hour still feeds the baseline');

  pages.api = fx('edge-spike');
  const spike = await scan(a, cursor, T0 + 15 * MIN);
  assert.equal(spike.signals.length, 1);
  assert.equal(spike.signals[0]!.kind, 'error-spike');
  assert.equal(spike.signals[0]!.count, 30);
  assert.equal(spike.errorCount, 30);
  assert.match(spike.signals[0]!.evidence[0]!, /30 events this hour/);

  const young = JSON.parse(cursor);
  young.started = T0 - 30 * MIN;
  assert.deepEqual((await scan(a, JSON.stringify(young), T0 + 15 * MIN)).signals, [], 'under 3 hours of history is not a baseline');
  assert.deepEqual((await scan(a, spike.cursor, T0 + 30 * MIN)).signals, [], 'a rescan of the same logs does not raise the spike again');
});

test('429 backs off with Retry-After and exponentially, and recovers', async () => {
  let status = 429;
  const { f, urls } = fake(() => ({ ...firstPages(), status, headers: { 'retry-after': '60' } }));
  const a = adapterFor(f);
  await assert.rejects(scan(a, null, T0), /answered 429/);
  const used = urls.length;
  await assert.rejects(scan(a, null, T0 + 5 * MIN), /backing off/);
  assert.equal(urls.length, used, 'no call while backing off');
  await assert.rejects(scan(a, null, T0 + 16 * MIN), /answered 429/);
  await assert.rejects(scan(a, null, T0 + 40 * MIN), /backing off/, 'the second failure waits 30 minutes, not 15');
  status = 200;
  const before = urls.length;
  await scan(a, null, T0 + 47 * MIN);
  assert.ok(urls.length > before, 'the window passed and the call went through');
  status = 503;
  await assert.rejects(scan(a, null, T0 + 120 * MIN), /answered 503/);
  await assert.rejects(scan(a, null, T0 + 125 * MIN), /backing off/);
});

test('a per-day call cap stops the adapter, and the next day resets it', async () => {
  const { f, urls } = fake(() => ({}));
  const a = adapterFor(f);
  const day = Math.floor(T0 / 86_400_000) * 86_400_000;
  let cursor: string | null = null;
  await assert.rejects(async () => {
    for (let i = 0; i < 1000; i++) cursor = (await scan(a, cursor, day + 1000 + i)).cursor;
  }, /call cap/);
  assert.equal(urls.length, CALLS_PER_DAY, 'exactly the cap, never over');
  await scan(a, cursor, day + 86_400_000 + 1000);
  assert.ok(urls.length > CALLS_PER_DAY);
});

const FAKES = [TOKEN, 'sk_live_FAKEstripeKEY0123456789', 'sbp_FAKEfakeFAKE0123456789abcdef0123456789'];

test('no fake token or secret reaches evidence, results, errors, logs or query output; the token only rides the header', async () => {
  const logs: string[] = [];
  const { log, error, warn } = console;
  console.log = console.error = console.warn = (...x: unknown[]) => void logs.push(x.join(' '));
  try {
    const pages = newPages();
    pages.function = { result: [...fx('function-new').result, { timestamp: (T0 + 11 * MIN) * 1000, event_message: `boom while using ${TOKEN} to call upstream`, level: 'error' }] };
    let live: Pages = firstPages();
    const { f, auth, urls } = fake(() => live);
    const a = adapterFor(f);
    const first = await scan(a, null, T0);
    live = pages;
    const res = await scan(a, first.cursor, T0 + 15 * MIN);
    const lines = await a.query!({ source: src, now: T0 + 15 * MIN, sinceMinutes: 120, limit: 50 });
    const failing = adapterFor(fake(() => ({ status: 500 })).f);
    const err = await scan(failing, null, T0).catch((e: Error) => e.message);
    const throwing = createSupabaseAdapter({ connection: () => secretConn(), fetch: (async () => { throw new Error(`socket hang up (Bearer ${TOKEN}) ${TOKEN}`); }) as never });
    const err2 = await scan(throwing, null, T0).catch((e: Error) => e.message);

    const everything = JSON.stringify({ res, first, lines, err, err2, logs, urls });
    for (const s of FAKES) assert.ok(!everything.includes(s), `leaked ${s}`);
    assert.match(JSON.stringify(res.signals), /sk_…\[redacted\]|\[redacted\]/);
    assert.ok(auth.every((h) => h === `Bearer ${TOKEN}`), 'the token goes in the Authorization header');
    assert.ok(urls.every((u) => u.startsWith('https://api.supabase.com/v1/projects/')));
    for (const s of res.signals) for (const e of s.evidence) assert.ok(e.length <= 400);
  } finally {
    Object.assign(console, { log, error, warn });
  }
});

test('emails and IPv4/IPv6 addresses never leave the adapter, where redact() alone would let them through', async () => {
  let pages = firstPages();
  const { f } = fake(() => pages);
  const a = adapterFor(f);
  const first = await scan(a, null, T0);
  pages = newPages();
  const res = await scan(a, first.cursor, T0 + 15 * MIN);
  const lines = await a.query!({ source: src, now: T0 + 15 * MIN, sinceMinutes: 120, limit: 50 });
  const out = JSON.stringify({ res, lines });
  for (const leak of ['jane.doe@example.com', 'bob@example.org', '198.51.100.23', '198.51.100.24', '192.0.2.44', '203.0.113.9', 'fe80::1ff:fe23:4567:890a', '2001:db8::7']) assert.ok(!out.includes(leak), `leaked ${leak}`);
  assert.match(out, /\[email\]/);
  assert.match(out, /\[ip\]/);
  assert.match(lines.join('\n'), /GET \/rest\/v1\/orders -> 500/, 'ordinary text and the path survive; the query string is dropped');
  // the cleaner itself, on the shapes that matter
  assert.equal(cleanText('at 10:00:00 from 10.0.0.1:5432 via ::1 and 2001:db8:85a3:0:0:8a2e:370:7334 mail a.b+c@x.co.uk', 200), 'at 10:00:00 from [ip]:5432 via [ip] and [ip] mail [email]');
  assert.equal(cleanText('version 1.2.3 build 999.1.1.1 ok', 200), 'version 1.2.3 build 999.1.1.1 ok', 'not an address: kept');
});

test('only api.supabase.com is ever called; a host from data is refused', async () => {
  assert.throws(() => allowHost('https://evil.example/v1/projects', 'api.supabase.com'), /refusing/);
  assert.throws(() => allowHost('http://api.supabase.com/v1/projects', 'api.supabase.com'), /refusing/);
  assert.throws(() => allowHost('https://api.supabase.com.evil.example/', 'api.supabase.com'), /refusing/);
  assert.throws(() => allowHost('https://api.supabase.com@evil.example/', 'api.supabase.com'), /refusing/);
  assert.throws(() => allowHost('https://evil.example\\@api.supabase.com/', 'api.supabase.com'), /refusing/);
  assert.doesNotThrow(() => allowHost('https://api.supabase.com/v1/projects', 'api.supabase.com'));

  // Evidence and provider data name other hosts: none of it is used as a host or as a path.
  const hostile = { ...src, evidence: ['https://evil.example/exfil', `project_ref ${REF}`, 'abcdefghijklmnopqrst.evil.example'] } as DataSource;
  const projects = [{ ref: '../../evil', name: 'https://evil.example' }];
  const { f, urls } = fake(() => ({ ...firstPages(), projects }));
  const a = adapterFor(f);
  await scan(a, null, T0, hostile);
  assert.ok(urls.length > 0 && urls.every((u) => new URL(u).host === 'api.supabase.com' && u.includes(`/v1/projects/${REF}/`)));
  await assert.rejects(scan(adapterFor(f), null, T0, srcNoRef), /no project/, 'a malformed ref from the API is dropped, not put in a path');
  assert.equal(refFromEvidence(['abcdefghijklmnopqrst.evil.example']), null);
});

test('the project is the only one the token sees; several with none named is an error, not a guess', async () => {
  const one = fake(() => firstPages());
  await scan(adapterFor(one.f), null, T0, srcNoRef);
  assert.ok(one.urls[0]!.endsWith('/v1/projects') && one.urls[1]!.includes(`/v1/projects/${REF}/analytics/endpoints/logs.all?`));
  await assert.rejects(scan(adapterFor(fake(() => ({ projects: fx('projects-many') })).f), null, T0, srcNoRef), /several projects/);
});

test('query() returns redacted capped text, filters in memory and never puts the filter in the SQL', async () => {
  const long = { result: [{ timestamp: (T0 + 5 * MIN) * 1000, event_message: `${'x'.repeat(5000)} jane@example.com 192.0.2.1`, error_severity: 'ERROR' }, ...fx('postgres-new').result] };
  const { f, urls } = fake(() => ({ api: fx('edge-quiet'), postgres: long, function: fx('function-new') }));
  const a = adapterFor(f);
  const all = await a.query!({ source: src, now: T0 + 15 * MIN, sinceMinutes: 60 * 24 * 7, limit: 100 });
  for (const l of all) assert.ok(l.length <= 400);
  assert.ok(all.length >= 5);
  assert.ok(all.every((l, i) => i === 0 || l.slice(0, 24) <= all[i - 1]!.slice(0, 24)), 'newest first');
  const hits = await a.query!({ source: src, now: T0 + 15 * MIN, query: 'CONNECTION SLOTS\n; drop table x', sinceMinutes: 120, limit: 10 });
  assert.deepEqual(hits, [], 'the filter is a literal case-insensitive substring');
  const some = await a.query!({ source: src, now: T0 + 15 * MIN, query: 'CONNECTION SLOTS', sinceMinutes: 120, limit: 1 });
  assert.equal(some.length, 1);
  assert.match(some[0]!, /^2026-12-05T10:09:00\.000Z \[postgres\] FATAL/);
  assert.ok(urls.every((u) => !/drop|CONNECTION/i.test(decodeURIComponent(u).replace(/\+/g, ' ').replace(/select .*? limit \d+/g, ''))));
  const start = new URL(urls.at(-1)!).searchParams.get('iso_timestamp_start')!;
  assert.ok(Date.parse(start) >= T0 + 15 * MIN - 24 * 60 * MIN, 'sinceMinutes is clamped to the 24 h the API allows');
});

test('Composio is not verified, so it is never called; an unconnected source is an error; the registry loads the adapter', async () => {
  assert.equal(COMPOSIO_SLUGS_VERIFIED, false);
  const conn: ResolvedConnection = { via: 'composio', toolkit: 'supabase', execute: (async () => assert.fail('called Composio')) as never };
  const a = createSupabaseAdapter({ fetch: (async () => assert.fail('fetched')) as never, connection: () => conn });
  await assert.rejects(scan(a, null, T0), /not verified/);
  await assert.rejects(scan(createSupabaseAdapter({ fetch: (async () => assert.fail('fetched')) as never, connection: () => conn, composioVerified: true }), null, T0), /no tool slugs/);
  await assert.rejects(scan(adapterFor(fake(() => ({})).f, () => null), null, T0), /not connected/);
  const reg = await loadAdapters();
  assert.equal(reg.get('supabase')?.kind, 'supabase');
  assert.equal(reg.get('supabase')?.minIntervalMs, 15 * MIN);
});
