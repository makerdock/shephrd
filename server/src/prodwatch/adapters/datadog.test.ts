import '../test-isolate.ts';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import type { DataSource } from '@shephrd/shared';
import type { ResolvedConnection } from '../connect.ts';
import { CALLS_PER_DAY } from './log-common.ts';
import { createDatadogAdapter, hostFor } from './datadog.ts';
import { loadAdapters } from './registry.ts';

const here = path.dirname(fileURLToPath(import.meta.url));
const fixture = (name: string, swap?: [string, string]): { data: { attributes: { timestamp: string } }[] } => {
  let text = fs.readFileSync(path.join(here, 'fixtures', 'datadog', `${name}.json`), 'utf8');
  if (swap) text = text.split(swap[0]).join(swap[1]);
  return JSON.parse(text);
};
const T0 = Date.parse('2026-12-05T10:00:00Z');
const MIN = 60_000;
const API = 'ddapi_FAKEapikey0123456789';
const APP = 'ddapp_FAKEappkey9876543210';
const mkSource = (evidence: string[] = ['package.json: dd-trace']) => ({ id: 'dd1', workspaceId: 'w', kind: 'datadog', status: 'connected', cursor: null, evidence }) as DataSource;
const src = mkSource();

interface Seen {
  url: string;
  headers: Record<string, string>;
  body: { filter: { query: string; from: string; to: string } };
}

/** A recorded fake of Datadog's Logs Search: it answers like the server does, only with events inside the requested window. */
function fake(page: () => { data: { attributes: { timestamp: string } }[] }, status: () => number = () => 200, headers: Record<string, string> = {}) {
  const seen: Seen[] = [];
  const f = async (url: string, init: { headers: Record<string, string>; body?: string }) => {
    const body = JSON.parse(init.body ?? '{}');
    seen.push({ url, headers: init.headers, body });
    const from = Date.parse(body.filter.from);
    const to = Date.parse(body.filter.to);
    const data = page().data.filter((d) => Date.parse(d.attributes.timestamp) >= from && Date.parse(d.attributes.timestamp) <= to);
    const s = status();
    return { status: s, ok: s < 400, headers: { get: (n: string) => headers[n.toLowerCase()] ?? null }, json: async () => ({ data: data.slice(0, 100), meta: { page: {} } }) };
  };
  return { f, seen };
}

const conn = (): ResolvedConnection => ({ via: 'secret', ids: ['prodwatch-datadog-api', 'prodwatch-datadog-app'], secret: (id) => (id === 'prodwatch-datadog-api' ? API : id === 'prodwatch-datadog-app' ? APP : null) });
const adapterFor = (f: unknown) => createDatadogAdapter({ fetch: f as never, connection: () => conn() });
const scan = (a: ReturnType<typeof createDatadogAdapter>, cursor: string | null, now: number, source = src) => a.scan({ source, cursor, now });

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
  assert.equal(g!.severity, 'high');
  assert.equal(g!.count, 2);
  assert.equal(second.errorCount, 2);
  assert.match(g!.signature, /^Error: Payment failed for \[email\] from \[ip\] and \[ip\] using FAKEKEYSECRET \| at charge \(pay\.ts\)$/);
  const all = JSON.stringify(second);
  assert.doesNotMatch(all, /jane\.doe|example\.com|203\.0\.113|2001:db8|8a2e/);

  const third = await scan(a, second.cursor, T0 + 20 * MIN);
  assert.deepEqual(third.signals, [], 'same page, same cursor: nothing new');
  assert.equal(third.errorCount, 0);
  const fourth = await scan(a, second.cursor, T0 + 30 * MIN);
  assert.deepEqual(fourth.signals, []);
});

test('a spike on a known group raises a spike signal; a quiet hour does not', async () => {
  let page = fixture('history');
  const { f } = fake(() => page);
  const a = adapterFor(f);
  const first = await scan(a, null, T0);

  page = fixture('quiet');
  const quiet = await scan(a, first.cursor, T0 + 10 * MIN);
  assert.deepEqual(quiet.signals, []);
  assert.equal(quiet.errorCount, 2, 'the quiet hour still feeds the scanner baseline');

  page = fixture('spike');
  const spike = await scan(a, first.cursor, T0 + 10 * MIN);
  assert.equal(spike.signals.length, 1);
  assert.equal(spike.signals[0]!.kind, 'error-spike');
  assert.equal(spike.signals[0]!.count, 40);
  assert.equal(spike.errorCount, 40);
  assert.match(spike.signals[0]!.evidence.join('\n'), /40 events this hour/);
  assert.doesNotMatch(JSON.stringify(spike), /10\.2\.3\.4/, 'an IPv4 address in the log text is stripped');
  const again = await scan(a, spike.cursor, T0 + 20 * MIN);
  assert.deepEqual(again.signals, [], 'a rescan of the same page does not spike again');
});

test('429 backs off with Retry-After and exponentially, 5xx too, and recovers', async () => {
  let status = 429;
  const { f, seen } = fake(() => fixture('history'), () => status, { 'retry-after': '60' });
  const a = adapterFor(f);
  await assert.rejects(scan(a, null, T0), /answered 429/);
  const used = seen.length;
  await assert.rejects(scan(a, null, T0 + 5 * MIN), /backing off/);
  assert.equal(seen.length, used, 'no call while backing off');
  await assert.rejects(scan(a, null, T0 + 11 * MIN), /answered 429/);
  await assert.rejects(scan(a, null, T0 + 30 * MIN), /backing off/, 'the second failure waits 20 minutes, not 10');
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

test('both keys go only in headers, and appear nowhere in signals, errors, logs or query output', async () => {
  const logged: string[] = [];
  const orig = { log: console.log, warn: console.warn, error: console.error };
  console.log = console.warn = console.error = (...args: unknown[]) => void logged.push(args.map(String).join(' '));
  try {
    // A log line that itself carries both keys, in the open and inside a stack frame.
    let page = fixture('history');
    const { f, seen } = fake(() => page);
    const a = adapterFor(f);
    const first = await scan(a, null, T0);
    page = fixture('new-group', ['FAKEKEYSECRET', `${API} and ${APP}`]);
    const second = await scan(a, first.cursor, T0 + 10 * MIN);
    const q = await a.query!({ source: src, now: T0 + 10 * MIN, sinceMinutes: 30, limit: 20, query: 'payment' });
    assert.ok(q.length > 0);

    const thrower = adapterFor(async () => {
      throw new Error(`socket hang up with DD-API-KEY ${API} and app ${APP}`);
    });
    const err = await scan(thrower, null, T0).catch((e: Error) => e.message);
    assert.match(String(err), /Datadog/);

    for (const text of [JSON.stringify(first), JSON.stringify(second), JSON.stringify(q), String(err), logged.join('\n'), JSON.stringify(src)]) {
      assert.ok(!text.includes(API) && !text.includes(APP), 'a key leaked');
    }
    assert.ok(seen.length >= 3);
    for (const r of seen) {
      assert.equal(r.headers['DD-API-KEY'], API);
      assert.equal(r.headers['DD-APPLICATION-KEY'], APP);
      assert.ok(!r.url.includes(API) && !r.url.includes(APP), 'a key in a URL');
    }
  } finally {
    Object.assign(console, orig);
  }
});

test('a missing key, or a Composio connection, is refused without a call', async () => {
  const { f, seen } = fake(() => fixture('history'));
  const noKey = createDatadogAdapter({ fetch: f as never, connection: () => ({ via: 'secret', ids: [], secret: (id) => (id === 'prodwatch-datadog-api' ? API : null) }) });
  await assert.rejects(scan(noKey, null, T0), /key not set \(prodwatch-datadog-app\)/);
  const viaComposio = createDatadogAdapter({ fetch: f as never, connection: () => ({ via: 'composio', toolkit: 'datadog', execute: (async () => ({})) as never }) });
  await assert.rejects(scan(viaComposio, null, T0), /API key only/);
  const none = createDatadogAdapter({ fetch: f as never, connection: () => null });
  await assert.rejects(scan(none, null, T0), /not connected/);
  assert.equal(seen.length, 0);
});

test('the host allow-list: each Datadog site maps to its API host, a foreign one is refused before any call', async () => {
  assert.equal(hostFor([]), 'api.datadoghq.com');
  assert.equal(hostFor(['DD_SITE: datadoghq.eu']), 'api.datadoghq.eu');
  assert.equal(hostFor(['site: us3.datadoghq.com']), 'api.us3.datadoghq.com');
  assert.equal(hostFor(['site=us5.datadoghq.com']), 'api.us5.datadoghq.com');
  assert.equal(hostFor(['DD_SITE: ddog-gov.com']), 'api.ddog-gov.com');
  const { f, seen } = fake(() => fixture('history'));
  const a = adapterFor(f);
  for (const bad of ['DD_SITE: evil.example.com', 'site: datadoghq.com.evil.io', 'DD_SITE: 127.0.0.1:8080']) {
    await assert.rejects(scan(a, null, T0, mkSource([bad])), /not an allowed site/);
  }
  assert.equal(seen.length, 0, 'nothing was sent anywhere');
  await scan(a, null, T0, mkSource(['DD_SITE: datadoghq.eu']));
  assert.equal(new URL(seen[0]!.url).hostname, 'api.datadoghq.eu');
  assert.equal(seen[0]!.headers['DD-API-KEY'], API);
});

test('query returns redacted, capped, filtered lines', async () => {
  const page = fixture('new-group', ['FAKEKEYSECRET', `OPENAI_API_KEY=sk-${'a'.repeat(30)} ${'x'.repeat(900)}`]);
  const { f, seen } = fake(() => page);
  const a = adapterFor(f);
  const lines = await a.query!({ source: src, now: T0 + 10 * MIN, sinceMinutes: 24 * 60, limit: 5, query: 'PAYMENT failed' });
  assert.equal(lines.length, 2);
  for (const l of lines) {
    assert.ok(l.length <= 400, 'capped');
    assert.doesNotMatch(l, /jane\.doe|203\.0\.113|2001:db8|sk-a{30}/);
    assert.match(l, /\[email\]/);
  }
  assert.equal(seen[0]!.body.filter.query, '*', 'a session reads logs, not only errors');
  const limited = await a.query!({ source: src, now: T0 + 10 * MIN, sinceMinutes: 24 * 60, limit: 3 });
  assert.equal(limited.length, 3);
});

test('the registry loads it as the datadog adapter, scanned every 10 minutes', async () => {
  const a = (await loadAdapters()).get('datadog')!;
  assert.equal(a.minIntervalMs, 10 * MIN);
  assert.equal(a.defaultCadenceMs, 10 * MIN);
  assert.equal(a.external, true);
  assert.equal(typeof a.query, 'function');
});
