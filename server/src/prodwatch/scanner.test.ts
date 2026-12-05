import './test-isolate.ts';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { PRODWATCH_DEFAULT_SETTINGS, type Anomaly, type DataSource, type ServerEvent } from '@shephrd/shared';
import { db } from '../store/db.ts';
import { createJournalAdapter } from './adapters/shephrd-journal.ts';
import type { ScanResult, Signal, SourceAdapter } from './adapters/types.ts';
import { COOLDOWN_MS, DAY_MS, HOUR_MS } from './baseline.ts';
import { ERROR_AFTER, ProdWatchScanner } from './scanner.ts';
import { getAnomalyByFingerprint, getSource, listAnomalies, readBudget, setSettings, setSourceStatus, upsertSource } from './store.ts';
import { fingerprint } from './fingerprint.ts';

// Runs under `npm test` (one shared temp SHEPHRD_DATA_DIR across test files): each test uses its own Workspace, and
// retires its source afterwards so a later tick in this file doesn't scan it again.

const here = path.dirname(fileURLToPath(import.meta.url));
const BURST = fs.readFileSync(path.join(here, 'adapters', 'fixtures', 'journal-burst.jsonl'), 'utf8');
const T0 = Date.parse('2026-12-05T10:00:00Z');
const MIN = 60_000;
let seq = 0;
let idSeq = 0;

function mode(m: 'off' | 'detect-only' | 'on') {
  setSettings({ mode: m, caps: PRODWATCH_DEFAULT_SETTINGS.caps });
}

function addSource(over: Partial<DataSource> = {}): DataSource {
  const n = ++seq;
  return upsertSource({
    id: `pws-${process.pid}-${n}`,
    workspaceId: `pww-${process.pid}-${n}`,
    kind: 'shephrd-journal',
    status: 'connected',
    evidence: [],
    connection: { via: 'local', ref: null },
    cadenceMs: 120_000,
    lastScanAt: null,
    cursor: null,
    baseline: null,
    error: null,
    createdAt: T0,
    ...over,
  });
}

const retire = (s: DataSource) => setSourceStatus(s.id, 'declined');

function fake(script: (call: number, now: number) => Partial<ScanResult> | Error): SourceAdapter & { calls: number } {
  const a = {
    kind: 'shephrd-journal' as const,
    minIntervalMs: 60_000,
    defaultCadenceMs: 120_000,
    external: false,
    calls: 0,
    async scan(ctx: { now: number }): Promise<ScanResult> {
      const r = script(a.calls++, ctx.now);
      if (r instanceof Error) throw r;
      return { signals: [], cursor: null, errorCount: 0, ...r };
    },
  };
  return a;
}

const sig = (signature: string, over: Partial<Signal> = {}): Signal => ({ kind: 'new-error-group', signature, severity: 'medium', count: 1, evidence: [`boom ${signature}`], ...over });

function scannerFor(adapter: SourceAdapter, clock: { now: number }, extra: Partial<ConstructorParameters<typeof ProdWatchScanner>[0]> = {}) {
  const events: ServerEvent[] = [];
  const scanner = new ProdWatchScanner({ adapters: () => new Map([[adapter.kind, adapter]]), now: () => clock.now, newId: () => `an-${process.pid}-${String(++idSeq).padStart(4, '0')}`, emit: (e) => events.push(e), ...extra });
  return { scanner, events };
}

const anomaliesOf = (s: DataSource): Anomaly[] => listAnomalies({ workspaceId: s.workspaceId });
const fp = (signature: string, kind = 'new-error-group') => fingerprint('shephrd-journal', kind, signature);

test('mode off does nothing; detect-only records anomalies but never calls the pipeline', async () => {
  const src = addSource();
  const adapter = fake(() => ({ signals: [sig('crash a', { crash: true })], errorCount: 1 }));
  const admitted: Anomaly[] = [];
  const clock = { now: T0 };
  const { scanner } = scannerFor(adapter, clock, { onAdmitted: (a) => void admitted.push(a) });

  mode('off');
  await scanner.tick();
  assert.equal(adapter.calls, 0);
  assert.equal(getSource(src.id)!.lastScanAt, null);

  mode('detect-only');
  await scanner.tick();
  assert.equal(adapter.calls, 1);
  const [a] = anomaliesOf(src);
  assert.equal(a!.state, 'open');
  assert.ok(a!.cooldownUntil, 'it took a card slot');
  assert.equal(admitted.length, 0, 'detect-only sends no brief and spawns nothing');

  clock.now += 2 * MIN;
  mode('on');
  await scanner.tick();
  assert.equal(adapter.calls, 2);
  retire(src);
});

test('mode on calls onAdmitted once per newly carded anomaly', async () => {
  const src = addSource({ baseline: { learningSince: T0 - 3 * DAY_MS, hours: {}, seen: [], carded: {} } });
  const adapter = fake((n) => ({ signals: [sig('plain')], errorCount: 1 + n * 0 }));
  const admitted: Anomaly[] = [];
  const clock = { now: T0 };
  const { scanner } = scannerFor(adapter, clock, { onAdmitted: (a) => void admitted.push(a) });
  mode('on');
  await scanner.tick();
  clock.now += 3 * MIN;
  await scanner.tick();
  assert.equal(admitted.length, 1, 'the second sighting is a bump, not a new card');
  assert.equal(anomaliesOf(src)[0]!.count, 2);
  retire(src);
  mode('detect-only');
});

test('per-source cadence: a source is scanned no sooner than its interval, and the adapter minimum wins', async () => {
  const src = addSource({ cadenceMs: 10_000 });
  const adapter = fake(() => ({}));
  const clock = { now: T0 };
  const { scanner } = scannerFor(adapter, clock);
  mode('detect-only');
  await scanner.tick();
  clock.now += 30_000;
  await scanner.tick();
  assert.equal(adapter.calls, 1, 'the adapter minimum (60 s) beats the row cadence (10 s)');
  clock.now += 31_000;
  await scanner.tick();
  assert.equal(adapter.calls, 2);
  retire(src);
});

test('the tick is re-entrancy guarded and scans sources one at a time', async () => {
  const a = addSource();
  const b = addSource();
  let inFlight = 0;
  let maxInFlight = 0;
  let release!: () => void;
  const gate = new Promise<void>((r) => (release = r));
  const adapter: SourceAdapter = {
    ...fake(() => ({})),
    async scan() {
      inFlight++;
      maxInFlight = Math.max(maxInFlight, inFlight);
      await gate;
      inFlight--;
      return { signals: [], cursor: null, errorCount: 0 };
    },
  };
  const clock = { now: T0 };
  const { scanner } = scannerFor(adapter, clock);
  mode('detect-only');
  const first = scanner.tick();
  await new Promise((r) => setImmediate(r));
  await scanner.tick(); // returns at once: one is running
  release();
  await first;
  assert.equal(maxInFlight, 1);
  assert.ok(getSource(a.id)!.lastScanAt && getSource(b.id)!.lastScanAt);
  retire(a);
  retire(b);
});

test('errors back off exponentially, the source goes to error status once, and nothing is carded', async () => {
  const src = addSource();
  const adapter = fake(() => new Error('journalctl: boom OPENAI_API_KEY=sk-test-123'));
  const clock = { now: T0 };
  const { scanner, events } = scannerFor(adapter, clock);
  mode('on');
  let last = 0;
  const gaps: number[] = [];
  for (let i = 0; i < 400 && getSource(src.id)!.status !== 'error'; i++) {
    const before = adapter.calls;
    await scanner.tick();
    if (adapter.calls > before) {
      if (last) gaps.push(clock.now - last);
      last = clock.now;
    }
    clock.now += MIN;
  }
  assert.equal(adapter.calls, ERROR_AFTER);
  assert.ok(gaps.every((g, i) => i === 0 || g >= gaps[i - 1]! * 2 - MIN), `gaps grow exponentially: ${gaps}`);
  const row = getSource(src.id)!;
  assert.equal(row.status, 'error');
  assert.ok(!row.error!.includes('sk-test-123'));
  assert.equal(anomaliesOf(src).length, 0);
  assert.equal(events.filter((e) => e.type === 'prodwatch').length, 1, 'one transition, one event');

  // It keeps trying (slowly) and recovers by itself.
  const okAdapter = fake(() => ({}));
  const again = scannerFor(okAdapter, clock);
  clock.now += 2 * 60 * MIN;
  await again.scanner.tick();
  assert.equal(getSource(src.id)!.status, 'connected');
  retire(src);
  mode('detect-only');
});

test('first 24 h is baseline learning: only a new crash group or a failed deploy becomes an anomaly', async () => {
  const src = addSource();
  const adapter = fake(() => ({
    signals: [sig('noisy'), sig('crash', { crash: true }), sig('deploy failed', { kind: 'failed-deploy', severity: 'high' })],
    errorCount: 30,
  }));
  const clock = { now: T0 };
  const { scanner } = scannerFor(adapter, clock);
  mode('detect-only');
  await scanner.tick();
  assert.deepEqual(anomaliesOf(src).map((a) => a.kind).sort(), ['failed-deploy', 'new-error-group']);
  assert.ok(!getAnomalyByFingerprint(src.id, fp('noisy')), 'learned as normal, no spike either (30 errors, still learning)');

  // After the window: the noisy group is already known, so it is not "new" now.
  clock.now += DAY_MS + MIN;
  await scanner.tick();
  assert.ok(!getAnomalyByFingerprint(src.id, fp('noisy')));
  retire(src);
});

test('a spike is ≥ 3× the 7-day hourly baseline above the floor, never during learning', async () => {
  const hours: Record<string, number> = {};
  const h0 = Math.floor(T0 / HOUR_MS);
  for (let h = h0 - 120; h < h0; h++) hours[h] = 4;
  const src = addSource({ baseline: { learningSince: T0 - 5 * DAY_MS, hours, seen: [fp('known')], carded: {} } });
  let errors = 11;
  const adapter = fake(() => ({ signals: [sig('known')], errorCount: errors }));
  const clock = { now: T0 };
  const { scanner } = scannerFor(adapter, clock);
  mode('detect-only');
  await scanner.tick();
  assert.equal(anomaliesOf(src).length, 0, '11 < 3 × 4 = 12');
  errors = 5;
  clock.now += 2 * MIN;
  await scanner.tick();
  const [spike] = anomaliesOf(src);
  assert.equal(spike!.kind, 'error-spike');
  assert.equal(spike!.severity, 'high');
  assert.match(spike!.evidenceRedacted[0]!, /16 errors this hour/);
  retire(src);
});

test('cooldown: a carded fingerprint does not card again for 24 h; a resolved-then-back one reopens after it', async () => {
  const src = addSource({ baseline: { learningSince: T0 - 5 * DAY_MS, hours: {}, seen: [], carded: {} } });
  let present = true;
  const adapter = fake(() => ({ signals: present ? [sig('bug')] : [], errorCount: present ? 1 : 0 }));
  const clock = { now: T0 };
  const { scanner } = scannerFor(adapter, clock);
  mode('detect-only');
  await scanner.tick();
  const first = anomaliesOf(src)[0]!;
  assert.equal(first.cooldownUntil, T0 + COOLDOWN_MS);

  // Gone for a day: resolved.
  present = false;
  clock.now = T0 + DAY_MS + MIN;
  await scanner.tick();
  assert.equal(getAnomalyByFingerprint(src.id, first.fingerprint)!.state, 'resolved');

  // Back: a regression, reopened as a fresh anomaly (new cooldown, fresh pipeline fields).
  present = true;
  clock.now += 3 * MIN;
  await scanner.tick();
  const back = getAnomalyByFingerprint(src.id, first.fingerprint)!;
  assert.equal(back.id, first.id);
  assert.equal(back.state, 'open');
  assert.equal(back.cooldownUntil, clock.now + COOLDOWN_MS);
  assert.equal(anomaliesOf(src).length, 1);
  retire(src);
});

test('regression by rate: ≥ 3× the carded rate reopens past the cooldown; the same rate does not', async () => {
  const src = addSource({ baseline: { learningSince: T0 - 5 * DAY_MS, hours: {}, seen: [], carded: {} } });
  let count = 2;
  const adapter = fake(() => ({ signals: [sig('rate bug', { count })], errorCount: count }));
  const clock = { now: T0 };
  const { scanner } = scannerFor(adapter, clock);
  mode('detect-only');
  await scanner.tick(); // carded at rate 2
  const id = anomaliesOf(src)[0]!.id;
  const bumpedState = (): Anomaly => getAnomalyByFingerprint(src.id, fp('rate bug'))!;

  clock.now = T0 + COOLDOWN_MS + MIN;
  count = 5;
  await scanner.tick(); // past the cooldown, but 5 < 3 × 2
  assert.equal(bumpedState().cooldownUntil, T0 + COOLDOWN_MS, 'same card, no new cooldown');

  clock.now += 3 * MIN;
  count = 6;
  await scanner.tick(); // 6 ≥ 3 × 2
  assert.equal(bumpedState().id, id);
  assert.equal(bumpedState().cooldownUntil, clock.now + COOLDOWN_MS);
  retire(src);
});

test('budget: 3 new cards per Workspace per day; extras stay uncarded for the digest, others are unaffected', async () => {
  const src = addSource({ baseline: { learningSince: T0 - 5 * DAY_MS, hours: {}, seen: [], carded: {} } });
  const other = addSource({ baseline: { learningSince: T0 - 5 * DAY_MS, hours: {}, seen: [], carded: {} } });
  let calls = 0;
  const adapter: SourceAdapter = {
    ...fake(() => ({})),
    async scan(ctx) {
      calls++;
      const names = ctx.source.id === src.id ? ['a', 'b', 'c', 'd', 'e'] : ['z'];
      return { signals: names.map((n) => sig(`bug ${n}`)), cursor: null, errorCount: names.length };
    },
  };
  const clock = { now: T0 };
  const { scanner } = scannerFor(adapter, clock);
  const cardsBefore = readBudget(T0).cards;
  mode('detect-only');
  await scanner.tick();
  const mine = anomaliesOf(src);
  assert.equal(mine.length, 5, 'all five are recorded');
  assert.equal(mine.filter((a) => a.cooldownUntil !== null).length, 3);
  assert.equal(mine.filter((a) => a.cooldownUntil === null).length, 2, 'the extras, counted for the digest');
  assert.equal(anomaliesOf(other).filter((a) => a.cooldownUntil !== null).length, 1);
  assert.ok(readBudget(T0).cards >= cardsBefore + 4);
  assert.ok(calls >= 2);

  // An overflowed one that shows up again tomorrow can take a slot.
  clock.now = T0 + DAY_MS + 2 * MIN;
  await scanner.tick();
  const carded = anomaliesOf(src).filter((a) => a.cooldownUntil !== null && a.cooldownUntil > clock.now);
  assert.deepEqual(carded.map((a) => a.summary.slice(-1)).sort(), ['d', 'e'], 'the two that never got a card take slots on the new day; the carded three just bump');
  retire(src);
  retire(other);
});

test('end to end: a synthetic error burst in the fake journal becomes an open anomaly; no secret reaches the store or the SSE payload', async () => {
  const src = addSource({ baseline: null });
  const runs: string[][] = [];
  const adapter = createJournalAdapter(async (args) => (runs.push(args), BURST));
  const clock = { now: T0 };
  const { scanner, events } = scannerFor(adapter, clock);
  mode('detect-only');
  await scanner.tick();

  const rows = anomaliesOf(src);
  assert.equal(rows.length, 1, 'learning window: the crash group is the only anomaly; the 12 repeated upstream errors are learned');
  const [crash] = rows;
  assert.equal(crash!.state, 'open');
  assert.equal(crash!.kind, 'new-error-group');
  assert.equal(crash!.severity, 'high');
  assert.equal(getSource(src.id)!.cursor, 's=abc;i=40');

  // After the learning window the same burst is a spike over a quiet baseline.
  clock.now += DAY_MS + MIN;
  await scanner.tick();
  assert.ok(runs[1]!.includes('--after-cursor=s=abc;i=40'));
  const kinds = anomaliesOf(src).map((a) => a.kind).sort();
  assert.deepEqual(kinds, ['error-spike', 'new-error-group']);
  assert.ok(events.some((e) => e.type === 'prodwatch'));

  // Security: nothing secret in any stored row (anomalies, the source row with its baseline/cursor) or any event.
  const stored = JSON.stringify([db.prepare(`SELECT * FROM anomalies WHERE workspace_id = ?`).all(src.workspaceId), db.prepare(`SELECT * FROM data_sources WHERE id = ?`).all(src.id)]);
  const wire = JSON.stringify(events);
  for (const [where, text] of [['store', stored], ['sse', wire], ['state', JSON.stringify(scanner.state())]] as const) {
    assert.ok(!text.includes('sk-test-123'), `${where}: api key`);
    assert.ok(!text.includes('abcDEF123456tokenvalue'), `${where}: bearer token`);
    assert.ok(!/Bearer\s+abc/.test(text), `${where}: bearer`);
  }
  assert.match(stored, /\[redacted\]/);
  retire(src);
});
