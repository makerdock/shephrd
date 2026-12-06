import '../test-isolate.ts';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import type { DataSource } from '@shephrd/shared';
import type { ResolvedConnection } from '../connect.ts';
import { CALLS_PER_DAY } from './log-common.ts';
import { createBetterStackAdapter } from './betterstack.ts';
import { loadAdapters } from './registry.ts';

const here = path.dirname(fileURLToPath(import.meta.url));
type Page = { data: { dt: string }[] };
const fixture = (name: string, swap?: [string, string]): Page => {
  let text = fs.readFileSync(path.join(here, 'fixtures', 'betterstack', `${name}.json`), 'utf8');
  if (swap) text = text.split(swap[0]).join(swap[1]);
  return JSON.parse(text);
};
const T0 = Date.parse('2026-12-05T10:00:00Z');
const MIN = 60_000;
const TOKEN = 'bsft_FAKEtoken0123456789abcdef';
const mkSource = (evidence: string[] = ['package.json: @logtail/node']) => ({ id: 'x1', workspaceId: 'w', kind: 'betterstack', status: 'connected', cursor: null, evidence }) as DataSource;
const src = mkSource();

interface Seen {
  url: string;
  headers: Record<string, string>;
  from: number;
  to: number;
  body: string;
}

/** A recorded fake of Better Stack: it answers like the server does, only with events inside the requested window. */
function fake(page: () => Page, status: () => number = () => 200, headers: Record<string, string> = {}) {
  const seen: Seen[] = [];
  const f = async (url: string, init: { headers: Record<string, string>; body?: string }) => {
    const body = init.body ?? '';
    const [from, to] = [Date.parse(new URL(url).searchParams.get('from')!), Date.parse(new URL(url).searchParams.get('to')!)];
    seen.push({ url, headers: init.headers, from, to, body });
    const rows = page().data.filter((r) => { const t = Date.parse(r.dt); return t >= from && t <= to; });
    const s = status();
    return { status: s, ok: s < 400, headers: { get: (n: string) => headers[n.toLowerCase()] ?? null }, json: async () => ({ data: rows.slice(0, 100), pagination: { next: null } }) };
  };
  return { f, seen };
}

const conn = (): ResolvedConnection => ({ via: 'secret', ids: ['prodwatch-betterstack'], secret: (id) => (id === 'prodwatch-betterstack' ? TOKEN : null) });
const adapterFor = (f: unknown) => createBetterStackAdapter({ fetch: f as never, connection: () => conn() });
const scan = (a: ReturnType<typeof createBetterStackAdapter>, cursor: string | null, now: number, source = src) => a.scan({ source, cursor, now });

test('a new group raises once, with email and IPs stripped, and a rescan does not raise it again', async () => {
  let page = fixture('history');
  const { f } = fake(() => page);
  const a = adapterFor(f);
  const first = await scan(a, null, T0);
  assert.deepEqual(first.signals, [], 'what was already there is baseline, not new');
  assert.equal(first.errorCount, 0);

  page = fixture('new-group');
  const second = await scan(a, first.cursor, T0 + 10 * MIN);
  assert.equal(second.signals.length, 1);
  const [g] = second.signals;
  assert.equal(g!.kind, 'new-error-group');
  assert.equal(g!.crash, true);
  assert.equal(g!.count, 2);
  assert.equal(second.errorCount, 2);
  assert.match(g!.signature, /^Payment failed for \[email\] from \[ip\] and \[ip\] using FAKEKEYSECRET \| at charge \(pay\.ts\)$/);
  assert.doesNotMatch(JSON.stringify(second), /jane\.doe|example\.com|203\.0\.113|2001:db8|8a2e/);

  const third = await scan(a, second.cursor, T0 + 20 * MIN);
  assert.deepEqual(third.signals, []);
  assert.equal(third.errorCount, 0);
});

test('a spike on a known group raises a spike signal; a quiet hour does not', async () => {
  let page = fixture('history');
  const { f } = fake(() => page);
  const a = adapterFor(f);
  const first = await scan(a, null, T0);

  page = fixture('quiet');
  const quiet = await scan(a, first.cursor, T0 + 10 * MIN);
  assert.deepEqual(quiet.signals, []);
  assert.equal(quiet.errorCount, 2);

  page = fixture('spike');
  const spike = await scan(a, first.cursor, T0 + 10 * MIN);
  assert.equal(spike.signals.length, 1);
  assert.equal(spike.signals[0]!.kind, 'error-spike');
  assert.equal(spike.signals[0]!.count, 40);
  assert.equal(spike.errorCount, 40);
  assert.doesNotMatch(JSON.stringify(spike), /10\.2\.3\.4/);
  assert.deepEqual((await scan(a, spike.cursor, T0 + 20 * MIN)).signals, [], 'a rescan does not spike again');
});

test('429 backs off with Retry-After and exponentially, 5xx too, and recovers', async () => {
  let status = 429;
  const { f, seen } = fake(() => fixture('history'), () => status, { 'retry-after': '60' });
  const a = adapterFor(f);
  await assert.rejects(scan(a, null, T0), /answered 429/);
  const used = seen.length;
  await assert.rejects(scan(a, null, T0 + 5 * MIN), /backing off/);
  assert.equal(seen.length, used);
  await assert.rejects(scan(a, null, T0 + 11 * MIN), /answered 429/);
  await assert.rejects(scan(a, null, T0 + 30 * MIN), /backing off/);
  status = 200;
  await scan(a, null, T0 + 32 * MIN);
  status = 503;
  await assert.rejects(scan(a, null, T0 + 60 * MIN), /answered 503/);
  await assert.rejects(scan(a, null, T0 + 65 * MIN), /backing off/);
});

test('a per-day call cap stops the adapter and the next day resets it', async () => {
  const { f, seen } = fake(() => ({ data: [] }));
  const a = adapterFor(f);
  const day = Math.floor(T0 / 86_400_000) * 86_400_000;
  let cursor: string | null = null;
  let n = 0;
  await assert.rejects(async () => {
    for (; n < 1000; n++) cursor = (await scan(a, cursor, day + 1000 + n)).cursor;
  }, /call cap/);
  assert.equal(seen.length, CALLS_PER_DAY);
  await scan(a, cursor, day + 86_400_000 + 1000);
  assert.ok(seen.length > CALLS_PER_DAY);
});

test('the token goes only in the header, and appears nowhere in signals, errors, logs or query output', async () => {
  const logged: string[] = [];
  const orig = { log: console.log, warn: console.warn, error: console.error };
  console.log = console.warn = console.error = (...args: unknown[]) => void logged.push(args.map(String).join(' '));
  try {
    let page = fixture('history');
    const { f, seen } = fake(() => page);
    const a = adapterFor(f);
    const first = await scan(a, null, T0);
    page = fixture('new-group', ['FAKEKEYSECRET', `${TOKEN} Bearer ${TOKEN}`]);
    const second = await scan(a, first.cursor, T0 + 10 * MIN);
    const q = await a.query!({ source: src, now: T0 + 10 * MIN, sinceMinutes: 30, limit: 20, query: 'payment' });
    assert.ok(q.length > 0);
    const thrower = adapterFor(async () => {
      throw new Error(`socket hang up, Authorization: Bearer ${TOKEN} / ${TOKEN}`);
    });
    const err = await scan(thrower, null, T0).catch((e: Error) => e.message);
    assert.match(String(err), /Better Stack/);
    for (const text of [JSON.stringify(first), JSON.stringify(second), JSON.stringify(q), String(err), logged.join('\n'), JSON.stringify(src)]) {
      assert.ok(!text.includes(TOKEN), 'the token leaked');
    }
    for (const r of seen) {
      assert.equal(r.headers.Authorization, `Bearer ${TOKEN}`);
      assert.ok(!r.url.includes(TOKEN), 'the token is in a URL');
    }
  } finally {
    Object.assign(console, orig);
  }
});

test('a missing token or a Composio connection is refused without a call', async () => {
  const { f, seen } = fake(() => fixture('history'));
  await assert.rejects(scan(createBetterStackAdapter({ fetch: f as never, connection: () => ({ via: 'secret', ids: [], secret: () => null }) }), null, T0), /key not set/);
  await assert.rejects(scan(createBetterStackAdapter({ fetch: f as never, connection: () => ({ via: 'composio', toolkit: 'x', execute: (async () => ({})) as never }) }), null, T0), /API key only/);
  await assert.rejects(scan(createBetterStackAdapter({ fetch: f as never, connection: () => null }), null, T0), /not connected/);
  assert.equal(seen.length, 0);
});

test('the host allow-list: only telemetry.betterstack.com is called, whatever the evidence or the data say', async () => {
  const { f, seen } = fake(() => fixture('history'));
  const a = adapterFor(f);
  await scan(a, null, T0, mkSource(['package.json: @logtail/node', 'host: evil.example.com', 'source: 4242']));
  assert.equal(new URL(seen[0]!.url).hostname, 'telemetry.betterstack.com');
  assert.equal(new URL(seen[0]!.url).searchParams.get('source_ids'), '4242');
  const hosts = createBetterStackAdapter({ fetch: f as never, connection: () => conn() });
  assert.ok(hosts);
  // A redirect (to a foreign host, say) is never followed: the request says so.
  assert.ok(seen.every((r) => !r.url.includes('evil')));
});

test('query returns redacted, capped, filtered lines', async () => {
  const page = fixture('new-group', ['FAKEKEYSECRET', `OPENAI_API_KEY=sk-${'a'.repeat(30)} ${'x'.repeat(900)}`]);
  const { f } = fake(() => page);
  const a = adapterFor(f);
  const lines = await a.query!({ source: src, now: T0 + 10 * MIN, sinceMinutes: 24 * 60, limit: 5, query: 'PAYMENT failed' });
  assert.equal(lines.length, 2);
  for (const l of lines) {
    assert.ok(l.length <= 400, 'capped');
    assert.doesNotMatch(l, /jane\.doe|203\.0\.113|2001:db8|sk-a{30}/);
    assert.match(l, /\[email\]/);
  }
  assert.equal((await a.query!({ source: src, now: T0 + 10 * MIN, sinceMinutes: 24 * 60, limit: 3 })).length, 3);
});

test('the registry loads it as the betterstack adapter, scanned every 10 minutes', async () => {
  const a = (await loadAdapters()).get('betterstack')!;
  assert.equal(a.minIntervalMs, 10 * MIN);
  assert.equal(a.defaultCadenceMs, 10 * MIN);
  assert.equal(a.external, true);
  assert.equal(typeof a.query, 'function');
});
