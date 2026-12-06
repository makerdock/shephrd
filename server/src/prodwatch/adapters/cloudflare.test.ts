import '../test-isolate.ts';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import type { DataSource } from '@shephrd/shared';
import { allowHost, cleanText } from '../adapter-kit.ts';
import type { ResolvedConnection } from '../connect.ts';
import { CALLS_PER_DAY, COMPOSIO_SLUGS_VERIFIED, createCloudflareAdapter, idsFromEvidence } from './cloudflare.ts';
import { loadAdapters } from './registry.ts';

const here = path.dirname(fileURLToPath(import.meta.url));
const fx = (name: string): any => JSON.parse(fs.readFileSync(path.join(here, 'fixtures', 'cloudflare', `${name}.json`), 'utf8'));
const T0 = Date.parse('2026-12-05T10:00:00Z');
const MIN = 60_000;
const TOKEN = 'cloudflare-literal-token-5b2e8d90c1f4';
const ACCOUNT = '0123456789abcdef0123456789abcdef';
const ZONE = 'fedcba9876543210fedcba9876543210';
const src = { id: 'c1', workspaceId: 'w', kind: 'cloudflare', status: 'connected', cursor: null, evidence: ['wrangler.toml', `account_id = "${ACCOUNT}"`] } as unknown as DataSource;

interface Script {
  graphql?: unknown;
  accounts?: unknown;
  status?: number;
  headers?: Record<string, string>;
}

/** A recorded fake of the Cloudflare API: no network. Records every call. */
function fake(script: () => Script) {
  const calls: { url: string; method: string; body: any }[] = [];
  const auth: (string | undefined)[] = [];
  const f = async (url: string, init: { headers: Record<string, string>; method: string; body?: string; redirect: string }) => {
    assert.equal(init.redirect, 'error');
    const body = init.body ? JSON.parse(init.body) : undefined;
    calls.push({ url, method: init.method, body });
    auth.push(init.headers.Authorization);
    const s = script();
    const u = new URL(url);
    const data = u.pathname.endsWith('/graphql') ? (s.graphql ?? fx('graphql-first')) : u.pathname.endsWith('/zones') ? fx('zones') : (s.accounts ?? fx('accounts'));
    const status = s.status ?? 200;
    return { status, ok: status < 400, headers: { get: (n: string) => s.headers?.[n.toLowerCase()] ?? null }, json: async () => data };
  };
  return { f, calls, auth };
}

const secretConn = (): ResolvedConnection => ({ via: 'secret', ids: ['prodwatch-cloudflare'], secret: () => TOKEN });
const adapterFor = (f: ReturnType<typeof fake>['f'], conn: () => ResolvedConnection | null = secretConn) => createCloudflareAdapter({ fetch: f as never, connection: () => conn() });
const scan = (a: ReturnType<typeof createCloudflareAdapter>, cursor: string | null, now: number, source: DataSource = src) => a.scan({ source, cursor, now });

test('a new group raises once and a rescan does not raise it again', async () => {
  let page: unknown = fx('graphql-first');
  const { f } = fake(() => ({ graphql: page }));
  const a = adapterFor(f);
  const first = await scan(a, null, T0);
  assert.deepEqual(first.signals, [], 'what is already in the analytics is learned, not raised');
  assert.equal(first.errorCount, 5);

  page = fx('graphql-new');
  const second = await scan(a, first.cursor, T0 + 15 * MIN);
  assert.equal(second.signals.length, 2);
  const edge = second.signals.find((s) => s.signature === 'edge HTTP 503')!;
  assert.equal(edge.kind, 'new-error-group');
  assert.equal(edge.severity, 'high');
  const worker = second.signals.find((s) => s.signature.startsWith('Worker billing'))!;
  assert.equal(worker.kind, 'new-error-group');
  assert.equal(worker.signature, 'Worker billing for [email] [ip]: exceededResources');
  assert.equal(second.errorCount, 7, 'only the errors since the last scan');

  const third = await scan(a, second.cursor, T0 + 30 * MIN);
  assert.deepEqual(third.signals, [], 'same analytics, same cursor: nothing is raised again');
  assert.equal(third.errorCount, 0);
  assert.deepEqual((await scan(a, null, T0 + 45 * MIN)).signals, [], 'a lost cursor only relearns');
});

test('a 5xx spike raises a spike signal with the rate; a quiet hour does not', async () => {
  let page: unknown = fx('graphql-first');
  const { f } = fake(() => ({ graphql: page }));
  const a = adapterFor(f);
  const first = await scan(a, null, T0);

  page = fx('graphql-quiet');
  const quiet = await scan(a, first.cursor, T0 + 15 * MIN);
  assert.deepEqual(quiet.signals, []);
  assert.equal(quiet.errorCount, 7, 'the quiet hour still feeds the baseline');

  page = fx('graphql-spike');
  const spike = await scan(a, first.cursor, T0 + 15 * MIN);
  assert.equal(spike.signals.length, 1);
  assert.equal(spike.signals[0]!.kind, 'error-spike');
  assert.equal(spike.signals[0]!.signature, 'edge 5xx rate');
  assert.equal(spike.signals[0]!.count, 120);
  assert.match(spike.signals[0]!.evidence[0]!, /120 this hour, 15\.0% of 800 requests/);
  assert.deepEqual((await scan(a, spike.cursor, T0 + 30 * MIN)).signals, [], 'the same hour rescanned does not spike again');
});

test('429 backs off with Retry-After and exponentially, and recovers', async () => {
  let status = 429;
  const { f, calls } = fake(() => ({ status, headers: { 'retry-after': '60' } }));
  const a = adapterFor(f);
  await assert.rejects(scan(a, null, T0), /answered 429/);
  const used = calls.length;
  await assert.rejects(scan(a, null, T0 + 5 * MIN), /backing off/);
  assert.equal(calls.length, used, 'no call while backing off');
  await assert.rejects(scan(a, null, T0 + 16 * MIN), /answered 429/);
  await assert.rejects(scan(a, null, T0 + 40 * MIN), /backing off/, 'the second failure waits 30 minutes, not 15');
  status = 200;
  const before = calls.length;
  await scan(a, null, T0 + 47 * MIN);
  assert.ok(calls.length > before);
  status = 503;
  await assert.rejects(scan(a, null, T0 + 120 * MIN), /answered 503/);
  await assert.rejects(scan(a, null, T0 + 125 * MIN), /backing off/);
});

test('a per-day call cap stops the adapter, and the next day resets it', async () => {
  const { f, calls } = fake(() => ({}));
  const a = adapterFor(f);
  const day = Math.floor(T0 / 86_400_000) * 86_400_000;
  let cursor: string | null = null;
  await assert.rejects(async () => {
    for (let i = 0; i < 1000; i++) cursor = (await scan(a, cursor, day + 1000 + i)).cursor;
  }, /call cap/);
  assert.equal(calls.length, CALLS_PER_DAY, 'exactly the cap, never over');
  await scan(a, cursor, day + 86_400_000 + 1000);
  assert.ok(calls.length > CALLS_PER_DAY);
});

const FAKES = [TOKEN, 'sk_live_FAKEstripeKEY0123456789'];

test('no fake token or secret reaches evidence, results, errors, logs or query output; the token only rides the header', async () => {
  const logs: string[] = [];
  const { log, error, warn } = console;
  console.log = console.error = console.warn = (...x: unknown[]) => void logs.push(x.join(' '));
  try {
    const leaky = fx('graphql-new');
    leaky.data.viewer.accounts[0].workers[1].dimensions.scriptName = `billing ${TOKEN} sk_live_FAKEstripeKEY0123456789`;
    let page: unknown = fx('graphql-first');
    const { f, auth, calls } = fake(() => ({ graphql: page }));
    const a = adapterFor(f);
    const first = await scan(a, null, T0);
    page = leaky;
    const res = await scan(a, first.cursor, T0 + 15 * MIN);
    const lines = await a.query!({ source: src, now: T0 + 15 * MIN, sinceMinutes: 120, limit: 50 });
    const failing = adapterFor(fake(() => ({ status: 500 })).f);
    const err = await scan(failing, null, T0).catch((e: Error) => e.message);
    const throwing = createCloudflareAdapter({ connection: () => secretConn(), fetch: (async () => { throw new Error(`socket hang up (Bearer ${TOKEN}) ${TOKEN}`); }) as never });
    const err2 = await scan(throwing, null, T0).catch((e: Error) => e.message);
    const gqlError = adapterFor(fake(() => ({ graphql: { data: null, errors: [{ message: `denied for ${TOKEN}` }] } })).f);
    const err3 = await scan(gqlError, null, T0).catch((e: Error) => e.message);

    const everything = JSON.stringify({ res, first, lines, err, err2, err3, logs, urls: calls.map((c) => c.url), bodies: calls.map((c) => c.body) });
    for (const s of FAKES) assert.ok(!everything.includes(s), `leaked ${s}`);
    assert.ok(auth.every((h) => h === `Bearer ${TOKEN}`), 'the token goes in the Authorization header');
    assert.ok(calls.every((c) => c.url.startsWith('https://api.cloudflare.com/client/v4/')));
    for (const s of res.signals) for (const e of s.evidence) assert.ok(e.length <= 400);
  } finally {
    Object.assign(console, { log, error, warn });
  }
});

test('emails and IPv4/IPv6 addresses never leave the adapter, where redact() alone would let them through', async () => {
  const dirty = fx('graphql-new');
  dirty.data.viewer.accounts[0].workers[1].dimensions.scriptName = 'edge for jane.doe@example.com at 198.51.100.7 and 2001:db8::7 and fe80::1ff:fe23:4567:890a';
  let page: unknown = fx('graphql-first');
  const { f } = fake(() => ({ graphql: page }));
  const a = adapterFor(f);
  const first = await scan(a, null, T0);
  page = dirty;
  const res = await scan(a, first.cursor, T0 + 15 * MIN);
  const lines = await a.query!({ source: src, now: T0 + 15 * MIN, sinceMinutes: 120, limit: 50 });
  const out = JSON.stringify({ res, lines });
  for (const leak of ['jane.doe@example.com', '198.51.100.7', '2001:db8::7', 'fe80::1ff:fe23:4567:890a']) assert.ok(!out.includes(leak), `leaked ${leak}`);
  assert.match(out, /\[email\]/);
  assert.match(out, /\[ip\]/);
  assert.equal(cleanText('from 10.0.0.1:5432 via ::1 at 10:00:00 mail a.b+c@x.co.uk', 100), 'from [ip]:5432 via [ip] at 10:00:00 mail [email]');
});

test('only api.cloudflare.com is ever called; a host or id from data is refused', async () => {
  assert.throws(() => allowHost('https://evil.example/client/v4/graphql', 'api.cloudflare.com'), /refusing/);
  assert.throws(() => allowHost('http://api.cloudflare.com/client/v4/graphql', 'api.cloudflare.com'), /refusing/);
  assert.throws(() => allowHost('https://api.cloudflare.com.evil.example/', 'api.cloudflare.com'), /refusing/);
  assert.throws(() => allowHost('https://api.cloudflare.com@evil.example/', 'api.cloudflare.com'), /refusing/);
  assert.doesNotThrow(() => allowHost('https://api.cloudflare.com/client/v4/graphql', 'api.cloudflare.com'));

  // Evidence naming hosts and ids the token can't see: none of it becomes a host or a path.
  const hostile = { ...src, evidence: ['https://evil.example/exfil', 'account_id = "ffffffffffffffffffffffffffffffff"', '../../etc/passwd'] } as DataSource;
  const accounts = { success: true, result: [{ id: '../../evil' }, { id: ACCOUNT }] };
  const { f, calls } = fake(() => ({ accounts }));
  await scan(adapterFor(f), null, T0, hostile);
  assert.ok(calls.every((c) => new URL(c.url).host === 'api.cloudflare.com'));
  assert.ok(calls.some((c) => c.url.includes(`account.id=${ACCOUNT}`)), 'a malformed id from the API is dropped');
  assert.equal(calls.find((c) => c.method === 'POST')!.body.variables.acct, ACCOUNT);
  assert.deepEqual(idsFromEvidence([`account_id = "${ACCOUNT}" zone ${ZONE}`, 'x'.repeat(40)]), [ACCOUNT, ZONE]);
});

test('read-only: the one POST is a GraphQL query, never a mutation, and the account and zones come from the token', async () => {
  const { f, calls } = fake(() => ({}));
  await scan(adapterFor(f), null, T0);
  assert.deepEqual(calls.map((c) => `${c.method} ${new URL(c.url).pathname}`), ['GET /client/v4/accounts', 'GET /client/v4/zones', 'POST /client/v4/graphql']);
  const body = calls[2]!.body;
  assert.match(body.query, /^query /);
  assert.ok(!/mutation/i.test(body.query));
  assert.deepEqual(body.variables.zones, [ZONE]);
  const many = fake(() => ({ accounts: fx('accounts-many') }));
  await assert.rejects(scan(adapterFor(many.f), null, T0, { ...src, evidence: [] } as DataSource), /several accounts/);
  await scan(adapterFor(many.f), null, T0); // named in the evidence: fine
});

test('query() returns redacted capped text, filters in memory and clamps the window', async () => {
  const long = fx('graphql-new');
  long.data.viewer.accounts[0].workers[0].dimensions.scriptName = `${'x'.repeat(5000)} jane@example.com 192.0.2.1`;
  const { f, calls } = fake(() => ({ graphql: long }));
  const a = adapterFor(f);
  const all = await a.query!({ source: src, now: T0 + 15 * MIN, sinceMinutes: 60 * 24 * 7, limit: 100 });
  assert.equal(all.length, 4);
  for (const l of all) assert.ok(l.length <= 400);
  assert.match(all[0]!, /^2026-12-05T10:00Z /);
  const some = await a.query!({ source: src, now: T0 + 15 * MIN, query: 'HTTP 503\n; drop', sinceMinutes: 120, limit: 1 });
  assert.equal(some.length, 0, 'the filter is a literal case-insensitive substring');
  assert.equal((await a.query!({ source: src, now: T0 + 15 * MIN, query: 'http 503', sinceMinutes: 120, limit: 1 })).length, 1);
  const gql = calls.filter((c) => c.method === 'POST').at(-1)!;
  assert.ok(Date.parse(gql.body.variables.from) >= T0 + 15 * MIN - 24 * 60 * MIN);
  assert.ok(!JSON.stringify(gql.body).includes('drop'));
});

test('Composio is not offered, so it is never called; an unconnected source is an error; the registry loads the adapter', async () => {
  assert.equal(COMPOSIO_SLUGS_VERIFIED, false);
  const conn: ResolvedConnection = { via: 'composio', toolkit: 'cloudflare', execute: (async () => assert.fail('called Composio')) as never };
  await assert.rejects(scan(createCloudflareAdapter({ fetch: (async () => assert.fail('fetched')) as never, connection: () => conn }), null, T0), /not verified/);
  await assert.rejects(scan(createCloudflareAdapter({ fetch: (async () => assert.fail('fetched')) as never, connection: () => conn, composioVerified: true }), null, T0), /no tool slugs/);
  await assert.rejects(scan(adapterFor(fake(() => ({})).f, () => null), null, T0), /not connected/);
  const reg = await loadAdapters();
  assert.equal(reg.get('cloudflare')?.kind, 'cloudflare');
  assert.equal(reg.get('cloudflare')?.minIntervalMs, 15 * MIN);
});
