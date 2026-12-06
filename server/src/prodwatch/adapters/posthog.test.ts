import '../test-isolate.ts';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import type { DataSource } from '@shephrd/shared';
import type { ResolvedConnection } from '../connect.ts';
import { CALLS_PER_DAY, COMPOSIO_SLUGS_VERIFIED, clean, createPostHogAdapter, hostOf } from './posthog.ts';
import { loadAdapters } from './registry.ts';

const here = path.dirname(fileURLToPath(import.meta.url));
const fx = (name: string): unknown => JSON.parse(fs.readFileSync(path.join(here, 'fixtures', 'posthog', name), 'utf8'));
const T0 = Date.parse('2026-12-05T10:30:00Z');
const MIN = 60_000;
const TOKEN = 'phx_FAKEpersonalkey0123456789';
const mk = (evidence: string[] = ['package.json: posthog-js', 'project: 777']) => ({ id: 's1', workspaceId: 'w', kind: 'posthog', status: 'connected', cursor: null, evidence }) as unknown as DataSource;
const src = mk();

interface Script {
  top?: unknown;
  volume?: unknown;
  exceptions?: unknown;
  status?: number;
  headers?: Record<string, string>;
}

interface Seen {
  url: string;
  method: string;
  auth?: string;
  sql?: string;
  body?: string;
}

/** A recorded fake of the PostHog API: no network. Routes HogQL by what the statement selects. */
function fake(script: () => Script) {
  const seen: Seen[] = [];
  const f = async (url: string, init: { method: string; headers: Record<string, string>; body?: string }) => {
    const sql = init.body ? (JSON.parse(init.body) as { query: { query: string } }).query.query : undefined;
    seen.push({ url, method: init.method, auth: init.headers.Authorization, sql, body: init.body });
    const s = script();
    const status = s.status ?? 200;
    let body: unknown;
    if (!sql) body = fx('projects.json');
    else if (sql.includes("event = '$exception'")) body = s.exceptions ?? fx('exceptions-first.json');
    else if (sql.includes('event IN (')) body = s.volume ?? fx('volume-normal.json');
    else body = s.top ?? fx('top-events.json');
    return { status, ok: status < 400, headers: { get: (n: string) => s.headers?.[n.toLowerCase()] ?? null }, json: async () => body };
  };
  return { f, seen };
}

const secretConn = (): ResolvedConnection => ({ via: 'secret', ids: ['prodwatch-posthog'], secret: () => TOKEN });
const adapterFor = (f: ReturnType<typeof fake>['f'], conn: () => ResolvedConnection | null = secretConn, extra: { callsPerDay?: number } = {}) => createPostHogAdapter({ fetch: f as never, connection: () => conn(), ...extra });
const scan = (a: ReturnType<typeof createPostHogAdapter>, cursor: string | null, now: number, source = src) => a.scan({ source, cursor, now });

test('a >50% hourly drop of a key event raises once; a normal hour and a mild dip do not', async () => {
  const normal = fake(() => ({ volume: fx('volume-normal.json') }));
  assert.deepEqual((await scan(adapterFor(normal.f), null, T0)).signals, [], 'a normal hour raises nothing');

  const mild = fake(() => ({ volume: fx('volume-mild.json') }));
  assert.deepEqual((await scan(adapterFor(mild.f), null, T0)).signals, [], 'a 40% dip is not a drop');

  const quiet = fake(() => ({ volume: fx('volume-quiet-event.json') }));
  assert.deepEqual((await scan(adapterFor(quiet.f), null, T0)).signals, [], 'a rarely-fired event reaching 0 is below the floor');

  const { f, seen } = fake(() => ({ volume: fx('volume-drop.json') }));
  const a = adapterFor(f);
  const first = await scan(a, null, T0);
  assert.equal(first.signals.length, 1);
  const [d] = first.signals;
  assert.equal(d!.kind, 'volume-drop');
  assert.match(d!.signature, /^event volume drop: \$pageview$/);
  assert.match(d!.evidence.join('\n'), /\$pageview: \d+ events in the hour ending 10:00 UTC/);
  assert.match(d!.evidence.join('\n'), /8\d% below the \d+\.\d mean for the same hour of day over the previous 7 days/);
  const used = seen.length;

  const again = await scan(a, first.cursor, T0 + 10 * MIN);
  assert.deepEqual(again.signals, [], 'the same hour is not judged again');
  assert.equal(seen.length, used + 1, 'only the exception read ran: no volume call for an hour already judged');

  const next = await scan(a, again.cursor, T0 + 60 * MIN);
  assert.deepEqual(next.signals.filter((s) => s.kind === 'volume-drop' && s.signature.includes('pageview')), [], 'still dropped an hour later: not raised again');
});

test('key events are $pageview plus the most frequent custom events; internal and odd names are left out', async () => {
  const { f, seen } = fake(() => ({ volume: fx('volume-normal.json') }));
  const res = await scan(adapterFor(f), null, T0);
  const sql = seen.find((s) => s.sql?.includes('event IN ('))!.sql!;
  assert.match(sql, /event IN \('\$pageview', 'signup', 'checkout', 'invite_sent'\)/);
  assert.ok(!sql.includes('autocapture') && !sql.includes('DROP'));
  const cur = JSON.parse(res.cursor!) as { top: { events: string[] } };
  assert.deepEqual(cur.top.events, ['$pageview', 'signup', 'checkout', 'invite_sent']);
});

test('a new $exception group raises once as a crash group; a rescan and a lost-cursor-free rescan do not repeat it', async () => {
  let page: unknown = fx('exceptions-first.json');
  const { f } = fake(() => ({ exceptions: page }));
  const a = adapterFor(f);
  const first = await scan(a, null, T0);
  assert.deepEqual(first.signals, [], 'groups already there are baseline, not new');
  assert.equal(first.errorCount, 0);

  page = fx('exceptions-new.json');
  const second = await scan(a, first.cursor, T0 + 10 * MIN);
  const groups = second.signals.filter((s) => s.kind === 'new-error-group');
  assert.equal(groups.length, 1);
  assert.equal(groups[0]!.crash, true, 'an unhandled exception is a crash group');
  assert.equal(groups[0]!.severity, 'high');
  assert.equal(second.errorCount, 4);

  const third = await scan(a, second.cursor, T0 + 20 * MIN);
  assert.deepEqual(third.signals, [], 'same page, advanced cursor: nothing new');
});

test('a spike on one exception group raises; a quiet hour does not', async () => {
  let page: unknown = fx('exceptions-first.json');
  const { f } = fake(() => ({ exceptions: page }));
  const a = adapterFor(f);
  const first = await scan(a, null, T0);
  page = fx('exceptions-quiet.json');
  const quiet = await scan(a, first.cursor, T0 + 10 * MIN);
  assert.deepEqual(quiet.signals, []);
  assert.equal(quiet.errorCount, 3, 'the quiet hour still feeds the baseline');
  page = fx('exceptions-spike.json');
  const spike = await scan(a, first.cursor, T0 + 10 * MIN);
  assert.equal(spike.signals.length, 1);
  assert.equal(spike.signals[0]!.kind, 'error-spike');
  assert.equal(spike.signals[0]!.count, 60);
  assert.equal(spike.errorCount, 58);
  assert.match(spike.signals[0]!.evidence.join('\n'), /60 events this hour/);
});

test('429 backs off with Retry-After and exponentially, 5xx too, and recovers', async () => {
  let status = 429;
  const { f, seen } = fake(() => ({ status, headers: { 'retry-after': '60' } }));
  const a = adapterFor(f);
  await assert.rejects(scan(a, null, T0), /answered 429/);
  const used = seen.length;
  await assert.rejects(scan(a, null, T0 + 5 * MIN), /backing off/);
  assert.equal(seen.length, used, 'no call while backing off');
  await assert.rejects(scan(a, null, T0 + 31 * MIN), /answered 429/);
  await assert.rejects(scan(a, null, T0 + 70 * MIN), /backing off/, 'the second failure waits an hour, not 30 minutes');
  status = 200;
  const ok = await scan(a, null, T0 + 95 * MIN);
  assert.equal(ok.errorCount, 0);
  status = 503;
  await assert.rejects(scan(a, null, T0 + 200 * MIN), /answered 503/);
  await assert.rejects(scan(a, null, T0 + 205 * MIN), /backing off/);
});

test('a per-day call cap stops the adapter, and the next day resets it', async () => {
  const { f, seen } = fake(() => ({}));
  const a = adapterFor(f, secretConn, { callsPerDay: 6 });
  const day = Math.floor(T0 / 86_400_000) * 86_400_000;
  let cursor: string | null = null;
  await assert.rejects(async () => {
    for (let i = 0; i < 50; i++) cursor = (await scan(a, cursor, day + 1000 + i)).cursor;
  }, /call cap/);
  assert.equal(seen.length, 6, 'exactly the cap, never over');
  await scan(a, cursor, day + 86_400_000 + 1000);
  assert.ok(seen.length > 6);
  assert.equal(CALLS_PER_DAY, 300);
});

const SECRETS = [TOKEN, 'sk-live-FAKEfakeFAKE123456', 'jane.doe@example.com', '203.0.113.7', '2001:db8::ff00:42:8329', '0190a1b2', 'sid=abc'];

test('no fake key reaches evidence, results, errors, logs or query output; the key only rides the header', async () => {
  const logs: string[] = [];
  const { log, error, warn } = console;
  console.log = console.error = console.warn = (...x: unknown[]) => void logs.push(x.join(' '));
  try {
    let page: unknown = fx('exceptions-first.json');
    const { f, seen } = fake(() => ({ exceptions: page, volume: fx('volume-drop.json') }));
    const a = adapterFor(f);
    const first = await scan(a, null, T0);
    page = fx('exceptions-new.json');
    const res = await scan(a, first.cursor, T0 + 10 * MIN);
    const lines = await a.query!({ source: src, now: T0, sinceMinutes: 60, limit: 50 });
    const failing = adapterFor(fake(() => ({ status: 500 })).f);
    const err = await scan(failing, null, T0).catch((e: Error) => e.message);

    const everything = JSON.stringify({ res, first, lines, err, logs, urls: seen.map((s) => s.url), sql: seen.map((s) => s.sql) });
    for (const s of SECRETS) assert.ok(!everything.includes(s), `leaked ${s}`);
    assert.match(everything, /\[email\]/);
    assert.match(everything, /\[ip\]/);
    assert.ok(seen.every((s) => s.auth === `Bearer ${TOKEN}`), 'the key goes in the Authorization header');
    assert.ok(seen.every((s) => s.url.startsWith('https://us.posthog.com/api/projects/')), 'one fixed host');
    assert.ok(!seen.some((s) => (s.body ?? '').includes(TOKEN)), 'never in a body');
    for (const s of res.signals) for (const e of s.evidence) assert.ok(e.length <= 400);
  } finally {
    Object.assign(console, { log, error, warn });
  }
});

test('person properties and distinct ids are never read', async () => {
  const { f, seen } = fake(() => ({}));
  await scan(adapterFor(f), null, T0);
  for (const s of seen) assert.ok(!/distinct_id|person|\$user|email|\$ip/i.test(s.sql ?? ''), s.sql);
  for (const s of seen) assert.ok(!s.sql || /^SELECT /.test(s.sql));
  assert.ok(seen.every((s) => s.method === 'GET' || s.url.endsWith('/query/')));
});

test('clean() strips emails, IPv4 and IPv6, URL queries and backticks, and keeps ordinary text', () => {
  const out = clean('a@b.co x.y+z@sub.example.org 10.0.0.255 192.168.1.1 ::1 fe80::1 2001:0db8:85a3:0000:0000:8a2e:0370:7334 1::2 at 10:30:45 v1.2.3 `x` https://h.dev/p?token=abc#frag Foo::bar');
  assert.doesNotMatch(out, /@|10\.0\.0|192\.168|fe80|2001|85a3|token=|frag|`/);
  assert.match(out, /10:30:45/, 'a clock time is not an address');
  assert.match(out, /v1\.2\.3/);
  assert.match(out, /https:\/\/h\.dev\/p(?!\?)/);
  assert.match(out, /Foo::bar/);
  assert.equal(clean('999.1.1.1'), '999.1.1.1', 'not an address');
  assert.equal(clean(clean('user_id=0190a1b2 and distinct_id: "abc"')), 'user_id=[id] and distinct_id: [id]', 'idempotent');
  assert.equal(clean('x'.repeat(1000), 50).length, 50);
});

test('the host allow-list: posthog.com hosts and a recorded self-host only', async () => {
  assert.equal(hostOf({ evidence: [] }), 'https://us.posthog.com');
  assert.equal(hostOf({ evidence: ['region: eu'] }), 'https://eu.posthog.com');
  assert.equal(hostOf({ evidence: ['host: eu.posthog.com'] }), 'https://eu.posthog.com');
  assert.equal(hostOf({ evidence: ['host: https://app.posthog.com/'] }), 'https://app.posthog.com');
  assert.equal(hostOf({ evidence: ['self-host: https://ph.acme.dev'] }), 'https://ph.acme.dev');
  for (const bad of ['host: https://evil.example.com', 'host: https://posthog.com.evil.io', 'host: http://eu.posthog.com', 'host: https://x@eu.posthog.com', 'host: https://eu.posthog.com:8443', 'self-host: http://ph.acme.dev', 'self-host: https://127.0.0.1', 'self-host: https://169.254.169.254', 'self-host: https://localhost', 'self-host: https://db.internal', 'self-host: https://[::1]', 'region: ap']) {
    assert.throws(() => hostOf({ evidence: [bad] }), /not allowed|region|not a URL/, bad);
  }
  const { f, seen } = fake(() => ({}));
  const foreign = mk(['project: 777', 'host: https://evil.example.com']);
  await assert.rejects(scan(adapterFor(f), null, T0, foreign), /not allowed/);
  assert.equal(seen.length, 0, 'the key was never sent anywhere');

  const eu = mk(['project: 777', 'host: eu.posthog.com']);
  await scan(adapterFor(f), null, T0, eu);
  assert.ok(seen.length > 0 && seen.every((s) => s.url.startsWith('https://eu.posthog.com/api/projects/777/query/')));
});

test('the project comes from the evidence, else the first project the key sees', async () => {
  const { f, seen } = fake(() => ({}));
  const res = await scan(adapterFor(f), null, T0, mk(['package.json: posthog-js']));
  assert.equal(seen[0]!.method, 'GET');
  assert.equal(seen[0]!.url, 'https://us.posthog.com/api/projects/');
  assert.ok(seen.slice(1).every((s) => s.url.includes('/projects/777/query/')));
  assert.equal((JSON.parse(res.cursor!) as { project: number }).project, 777);
});

test('Composio is off while its slugs are unverified', async () => {
  assert.equal(COMPOSIO_SLUGS_VERIFIED, false);
  const conn: ResolvedConnection = { via: 'composio', toolkit: 'posthog', execute: (async () => assert.fail('called Composio')) as never };
  const a = createPostHogAdapter({ fetch: (async () => assert.fail('fetched')) as never, connection: () => conn });
  await assert.rejects(scan(a, null, T0), /not verified/);
});

test('query() returns redacted, capped, filtered text lines', async () => {
  const { f, seen } = fake(() => ({ exceptions: fx('exceptions-new.json') }));
  const a = adapterFor(f);
  const all = await a.query!({ source: src, now: T0, sinceMinutes: 90, limit: 10 });
  assert.equal(all.length, 2);
  for (const l of all) assert.ok(l.length <= 400);
  assert.ok(all.some((l) => l.startsWith('Error: charge failed')));
  for (const s of SECRETS) assert.ok(!all.join('').includes(s), s);
  const only = await a.query!({ source: src, now: T0, query: 'CHARGE failed\nis:x', sinceMinutes: 90, limit: 10 });
  assert.equal(only.length, 0, 'the newline-flattened filter matches nothing');
  const some = await a.query!({ source: src, now: T0, query: 'charge failed', sinceMinutes: 90, limit: 1 });
  assert.equal(some.length, 1);
  assert.match(seen.at(-1)!.sql!, /timestamp >= toDateTime\('2026-12-05 10:29:00'\)|timestamp >= toDateTime\('2026-12-05 09:00:00'\)/);
});

test('an unconnected source is an error, and the registry loads the adapter', async () => {
  const a = adapterFor(fake(() => ({})).f, () => null);
  await assert.rejects(scan(a, null, T0), /not connected/);
  assert.equal((await loadAdapters()).get('posthog')?.kind, 'posthog');
});
