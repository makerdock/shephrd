import { test } from 'node:test';
import assert from 'node:assert/strict';
import type { AttentionItem, ShephrdEvent, SystemLoad } from '@shephrd/shared';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { LoadGuard, RESUME_HOLD_MS, SAMPLE_MS, WAKE_WINDOW_MS, type GuardAgent, type GuardDeps } from './load-guard.ts';
import { toldStore } from './told-store.ts';
import { classify, DEFAULT_THRESHOLDS, initialPolicy, pickPause, readSettings, step, type LoadSample } from './policy.ts';
import { groupByPane, heavyLabel, linuxMemory, parseMeminfo, parsePsi, readLinuxMemory, parseEnvPs, parseEtime, parsePs, parseTherm, pressureLevel, type RawSample } from './sample.ts';
import { duration, findOrphans, heavyGroups, parseDescribe, type OrphanProcs } from './orphans.ts';
import { parseDu } from './disk.ts';

/** Ticks of calm before a resume goes out. */
const HOLD = RESUME_HOLD_MS / SAMPLE_MS;
const GB = 1024 ** 3;
const T = DEFAULT_THRESHOLDS;
const at = (load1: number, extra: Partial<LoadSample> = {}): LoadSample => ({ load1, cores: 10, memory: 'normal', thermal: 'nominal', diskFreeBytes: 100 * GB, ...extra });

// ---- policy -------------------------------------------------------------------------------

test('classify: load per core, memory, thermal and disk each set the level', () => {
  assert.equal(classify(at(3), T, 'enter').level, 'ok');
  assert.equal(classify(at(8), T, 'enter').level, 'busy');
  assert.deepEqual(classify(at(14), T, 'enter'), { level: 'overloaded', reasons: ['load 1.4×/core'] });
  assert.equal(classify(at(1, { memory: 'warn' }), T, 'enter').level, 'busy');
  assert.equal(classify(at(1, { memory: 'critical' }), T, 'enter').level, 'overloaded');
  assert.equal(classify(at(1, { thermal: 'fair' }), T, 'enter').level, 'busy');
  assert.equal(classify(at(1, { thermal: 'serious' }), T, 'enter').level, 'overloaded');
  assert.deepEqual(classify(at(1, { diskFreeBytes: 2.3 * GB }), T, 'enter').reasons, ['disk 2.3 GB free']);
  // An unread disk (0) never trips it.
  assert.equal(classify(at(1, { diskFreeBytes: 0 }), T, 'enter').level, 'ok');
  // Exit thresholds are lower: 1.0×/core is still overloaded on the way down, but would not enter it.
  assert.equal(classify(at(10), T, 'enter').level, 'busy');
  assert.equal(classify(at(10), T, 'exit').level, 'overloaded');
});

test('step: rising needs riseSamples in a row, a single spike does nothing', () => {
  let s = { ...initialPolicy(0), changed: false };
  s = step(s, at(20), T, 1);
  assert.equal(s.level, 'ok');
  assert.equal(s.changed, false);
  s = step(s, at(3), T, 2); // the spike is gone: the count resets
  s = step(s, at(20), T, 3);
  assert.equal(s.level, 'ok');
  s = step(s, at(20), T, 4);
  assert.equal(s.level, 'overloaded');
  assert.equal(s.changed, true);
  assert.equal(s.since, 4);
});

test('step: hysteresis — hovering between exit and enter holds the level, calmSamples under exit drop it', () => {
  let s = { ...initialPolicy(0), changed: false };
  s = step(s, at(20), T, 1);
  s = step(s, at(20), T, 2);
  assert.equal(s.level, 'overloaded');
  // 1.0–1.2×/core: under the enter line (1.25) but over the exit line (0.9): stays overloaded however long.
  for (let i = 0; i < 10; i++) s = step(s, at(10 + (i % 3)), T, 3 + i);
  assert.equal(s.level, 'overloaded');
  // Under the exit line: needs 3 samples in a row; a bump in between resets the count.
  s = step(s, at(5), T, 20);
  s = step(s, at(5), T, 21);
  s = step(s, at(11), T, 22);
  s = step(s, at(5), T, 23);
  s = step(s, at(5), T, 24);
  assert.equal(s.level, 'overloaded');
  s = step(s, at(5), T, 25);
  assert.equal(s.level, 'ok', 'drops straight to what the exit test says (0.5×/core is under busy exit 0.55)');
  assert.equal(s.changed, true);
});

test('step: overloaded can drop to busy, and busy to ok later', () => {
  let s = { ...initialPolicy(0), changed: false };
  for (let i = 0; i < 2; i++) s = step(s, at(20), T, i);
  for (let i = 0; i < 3; i++) s = step(s, at(7), T, 10 + i);
  assert.equal(s.level, 'busy');
  for (let i = 0; i < 3; i++) s = step(s, at(2), T, 20 + i);
  assert.equal(s.level, 'ok');
});

test('readSettings: the file overrides numbers, bad values keep defaults, enabled can be turned off', () => {
  const s = readSettings(JSON.stringify({ overloadedPerCore: 2, busyPerCore: 'x', maxPaused: -1, enabled: false }));
  assert.equal(s.thresholds.overloadedPerCore, 2);
  assert.equal(s.thresholds.busyPerCore, T.busyPerCore);
  assert.equal(s.thresholds.maxPaused, T.maxPaused);
  assert.equal(s.enabled, false);
  assert.deepEqual(readSettings('{not json').thresholds, T);
});

test('pickPause: heaviest first, over pauseMinCpu, capped by maxPaused minus those already paused', () => {
  const panes = [
    { paneId: 'a', agent: null, cpu: 90, rssBytes: 0, processes: {} },
    { paneId: 'b', agent: null, cpu: 300, rssBytes: 0, processes: {} },
    { paneId: 'c', agent: null, cpu: 10, rssBytes: 0, processes: {} },
    { paneId: null, agent: null, cpu: 500, rssBytes: 0, processes: {} },
  ];
  assert.deepEqual(pickPause(panes, new Set(), T), ['b', 'a']);
  assert.deepEqual(pickPause(panes, new Set(['b']), { ...T, maxPaused: 2 }), ['a']);
  assert.deepEqual(pickPause(panes, new Set(['x', 'y']), { ...T, maxPaused: 2 }), []);
});

// ---- sampling parsers --------------------------------------------------------------------

test('ps parsing: heavy processes grouped by the HERDR_PANE_ID they inherited', () => {
  const rows = parsePs(
    [
      '47427 100.0 316336 /Applications/Xcode.app/Contents/Developer/Toolchains/XcodeDefault.xctoolchain/usr/bin/swift-frontend',
      '47568  27.5 154688 /Applications/Xcode.app/Contents/Developer/Toolchains/XcodeDefault.xctoolchain/usr/bin/swift-frontend',
      '  500  80.0  10000 /opt/homebrew/bin/node',
      '  501  90.0  10000 /opt/homebrew/bin/node',
      '  600   5.0   1000 /usr/lib/launchd_sim',
      '  700  50.0   1000 /Applications/Google Chrome.app/Contents/MacOS/Google Chrome',
    ].join('\n'),
  );
  assert.equal(rows.length, 6);
  assert.equal(rows[5]!.name, 'Google Chrome');
  const env = parseEnvPs(
    [
      '47427 /x/swift-frontend -frontend -c a.swift HOME=/u HERDR_PANE_ID=w1:p1 PATH=/bin',
      '47568 /x/swift-frontend -frontend HERDR_PANE_ID=w1:p2',
      '500 node --test src/a.test.ts HERDR_PANE_ID=w1:p2',
      '501 node src/index.ts HERDR_PANE_ID=w1:p3',
      '600 launchd_sim',
    ].join('\n'),
  );
  const { panes, simulators } = groupByPane(rows, env);
  assert.equal(simulators, 1);
  const byId = new Map(panes.map((p) => [p.paneId, p]));
  assert.deepEqual(byId.get('w1:p1')!.processes, { 'swift-frontend': 1 });
  assert.deepEqual(byId.get('w1:p2')!.processes, { 'swift-frontend': 1, 'node --test': 1 });
  assert.equal(byId.get('w1:p2')!.cpu, 108);
  // A busy server (no test args) still counts by its CPU.
  assert.deepEqual(byId.get('w1:p3')!.processes, { node: 1 });
  assert.equal(byId.get(null)!.processes.launchd_sim, 1);
  assert.equal(panes[0]!.paneId, 'w1:p2', 'heaviest first');
  assert.equal(heavyLabel({ pid: 1, cpu: 3, rssBytes: 0, name: 'node' }, 'node server.js HERDR_PANE_ID=x'), null);
});

test('memory pressure and pmset thermal parsing', () => {
  assert.equal(pressureLevel('1\n'), 'normal');
  assert.equal(pressureLevel('2'), 'warn');
  assert.equal(pressureLevel('4'), 'critical');
  assert.equal(pressureLevel(''), null);
  assert.deepEqual(parseTherm('Note: No thermal warning level has been recorded\nNote: No performance warning level has been recorded'), { state: 'nominal', speedLimit: null });
  assert.deepEqual(parseTherm('CPU_Scheduler_Limit \t= 100\nCPU_Available_CPUs \t= 12\nCPU_Speed_Limit \t= 70'), { state: 'serious', speedLimit: 70 });
  assert.equal(parseTherm('CPU_Speed_Limit = 95').state, 'fair');
  assert.equal(parseTherm('').state, null);
  assert.deepEqual([...parseDu('123\t/a b\n4\t/c\n')], [['/a b', 123 * 1024], ['/c', 4096]]);
});

// ---- the guard, with a stub herdr ---------------------------------------------------------

function harness(opts: { agents?: GuardAgent[]; enabled?: boolean; procs?: OrphanProcs; store?: GuardDeps['store']; prompt?: GuardDeps['prompt'] } = {}) {
  let now = 1000;
  /** Stops while the fake Mac sleeps, like `performance.now`. */
  let mono = 1000;
  let sample: RawSample = raw(2);
  const sent: { paneId: string; text: string }[] = [];
  const events: ShephrdEvent[] = [];
  const agents: GuardAgent[] = opts.agents ?? [
    { paneId: 'w1:p1', name: 'claude-1', status: 'working', cwd: '/wt/a' },
    { paneId: 'w1:p2', name: 'claude-2', status: 'working', cwd: '/wt/b' },
    { paneId: 'w1:p3', name: 'claude-3', status: 'idle', cwd: '/wt/c' },
  ];
  const deps: GuardDeps = {
    sample: async () => ({ ...sample, at: now }),
    thermal: async () => ({ state: 'nominal', speedLimit: null }),
    store: opts.store,
    prompt: opts.prompt ?? (async (paneId, text) => {
      if (paneId === 'gone') throw new Error('no such pane');
      sent.push({ paneId, text });
    }),
    agents: () => agents,
    regenerable: async () => [{ path: '/u/Library/Developer/Xcode/DerivedData', bytes: 40 * GB, what: 'Xcode DerivedData' }],
    emit: (ev) => events.push(ev),
    settings: () => ({ thresholds: T, enabled: opts.enabled ?? true }),
    now: () => now,
    mono: () => mono,
    procs: opts.procs,
  };
  const guard = new LoadGuard(deps);
  return {
    guard,
    sent,
    events,
    set(s: RawSample) {
      sample = s;
    },
    async tick(n = 1) {
      for (let i = 0; i < n; i++) {
        now += 15_000;
        mono += 15_000;
        await guard.tick();
      }
    },
    /** A tick that comes `ms` late with the Mac awake: both clocks move. */
    async lateTick(ms: number) {
      now += ms;
      mono += ms;
      await guard.tick();
    },
    /** The Mac sleeps `ms`: the wall clock moves, the monotonic one doesn't. */
    sleep(ms: number) {
      now += ms;
    },
    loads: () => events.filter((e): e is { type: 'load'; load: SystemLoad } => e.type === 'load'),
    cards: () => events.filter((e): e is { type: 'attention'; workspaceId: string; items: AttentionItem[] } => e.type === 'attention').at(-1)?.items ?? [],
  };
}

function raw(load1: number, extra: Partial<RawSample> = {}): RawSample {
  return {
    at: 0,
    load1,
    load5: load1,
    cores: 10,
    memory: 'normal',
    disk: { path: '/', freeBytes: 100 * GB, totalBytes: 460 * GB },
    panes: [
      { paneId: 'w1:p1', agent: null, cpu: 220, rssBytes: 1, processes: { 'swift-frontend': 2 } },
      { paneId: 'w1:p2', agent: null, cpu: 15, rssBytes: 1, processes: { 'node --test': 1 } },
    ],
    simulators: 0,
    lockHeld: false,
    lockOwner: null,
    ...extra,
  };
}

test('overloaded: the heaviest agent is paused, other working agents redirected, idle ones left alone; resume on recovery', async () => {
  const h = harness();
  h.set(raw(20));
  await h.tick(1);
  assert.equal(h.sent.length, 0, 'one sample over the line is not enough (riseSamples 2)');
  await h.tick(1);
  assert.equal(h.guard.level, 'overloaded');
  assert.deepEqual(
    h.sent.map((s) => s.paneId),
    ['w1:p1', 'w1:p2'],
  );
  assert.match(h.sent[0]!.text, /^\[shephrd\] The Mac is overloaded: pause heavy work \(builds, tests, simulators\) until I say resume\./);
  assert.match(h.sent[1]!.text, /^\[shephrd\] The Mac is overloaded \(load 2\.0×\/core\): switch to lighter work.*one test target instead of the whole suite.*no parallel builds.*no second simulator/);
  assert.deepEqual(h.loads().at(-1)!.load.paused, ['w1:p1']);
  assert.equal(h.loads().at(-1)!.load.panes[0]!.agent, 'claude-1', 'panes carry the agent name');

  // Staying overloaded says nothing again.
  await h.tick(3);
  assert.equal(h.sent.length, 2);

  // Recovering takes calmSamples (3) under the exit line, and RESUME_HOLD_MS of calm before both are told to resume.
  h.set(raw(2));
  await h.tick(3);
  assert.equal(h.guard.level, 'ok');
  assert.equal(h.sent.length, 2);
  await h.tick(HOLD);
  assert.deepEqual(
    h.sent.slice(2).map((s) => [s.paneId, s.text]),
    [
      ['w1:p1', '[shephrd] Load is back to normal: resume. Keep builds and test runs one at a time.'],
      ['w1:p2', '[shephrd] Load is back to normal: resume. Keep builds and test runs one at a time.'],
    ],
  );
  assert.deepEqual(h.loads().at(-1)!.load.paused, []);
});

test('flapping: a dip under overloaded and back says nothing, in either direction', async () => {
  const h = harness();
  h.set(raw(20));
  await h.tick(2);
  assert.equal(h.sent.length, 2);
  for (let i = 0; i < 4; i++) {
    h.set(raw(7)); // busy
    await h.tick(4);
    assert.equal(h.guard.level, 'busy');
    h.set(raw(20));
    await h.tick(3);
    assert.equal(h.guard.level, 'overloaded');
  }
  assert.equal(h.sent.length, 2, 'the status never really changed');
  h.set(raw(2));
  await h.tick(3 + HOLD);
  assert.equal(h.sent.length, 4);
  // A new episode is a change again.
  h.set(raw(20));
  await h.tick(2);
  assert.equal(h.sent.length, 6);
});

test('a restart neither repeats the pause nor forgets the resume', async () => {
  const file = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'shephrd-told-')), 'told.json');
  const a = harness({ store: toldStore(file) });
  a.set(raw(20));
  await a.tick(2);
  assert.equal(a.sent.length, 2);
  const b = harness({ store: toldStore(file) });
  b.set(raw(20));
  await b.tick(4);
  assert.equal(b.sent.length, 0);
  b.set(raw(2));
  await b.tick(3 + HOLD);
  assert.deepEqual(b.sent.map((s) => s.paneId), ['w1:p1', 'w1:p2']);
  assert.deepEqual(toldStore(file).read(), { paused: [], redirected: [], manual: false });
  fs.writeFileSync(file, '{torn');
  assert.equal(toldStore(file).read(), null);
});

test('a send that timed out may have landed: it is not said again', async () => {
  let tries = 0;
  const h = harness({ prompt: async () => { tries++; throw Object.assign(new Error('herdr did not answer'), { code: 'prompt_uncertain' }); } });
  h.set(raw(20));
  await h.tick(6);
  assert.equal(tries, 2, 'one try per agent');
});

test('a pane that turns heavy while still overloaded is paused too (after its redirect)', async () => {
  const h = harness();
  h.set(raw(20));
  await h.tick(2);
  h.set(raw(20, { panes: [{ paneId: 'w1:p2', agent: null, cpu: 400, rssBytes: 1, processes: { xcodebuild: 1 } }] }));
  await h.tick(1);
  assert.deepEqual(
    h.sent.map((s) => [s.paneId, s.text.slice(0, 40)]),
    [
      ['w1:p1', '[shephrd] The Mac is overloaded: pause h'],
      ['w1:p2', '[shephrd] The Mac is overloaded (load 2.'],
      ['w1:p2', '[shephrd] The Mac is overloaded: pause h'],
    ],
  );
});

test('admission: spawns queue while overloaded and start one per sample once load drops', async () => {
  const h = harness();
  const started: string[] = [];
  const told: string[] = [];
  // Not overloaded: starts at once.
  const now = await h.guard.admit({ kind: 'session', label: 'A', workspaceId: 'w1' }, async () => (started.push('A'), 'a'));
  assert.deepEqual(now, { queued: false, result: 'a' });

  h.set(raw(20));
  await h.tick(2);
  const q1 = await h.guard.admit({ kind: 'session', label: 'B', workspaceId: 'w1' }, async () => (started.push('B'), 'b'), (r) => told.push(String(r)));
  const q2 = await h.guard.admit({ kind: 'project', label: 'C', workspaceId: 'w1' }, async () => (started.push('C'), 'c'), (r) => told.push(String(r)));
  assert.equal(q1.queued, true);
  assert.equal(q2.queued && q2.position, 2);
  assert.match(q1.queued ? q1.reason : '', /^Queued: the Mac is overloaded \(load 2\.0×\/core\)\. It starts by itself when load drops\./);
  assert.deepEqual(started, ['A']);
  assert.deepEqual(h.loads().at(-1)!.load.queue.map((q) => q.label), ['B', 'C']);

  h.set(raw(2));
  await h.tick(2);
  assert.deepEqual(started, ['A'], 'still overloaded until calm');
  await h.tick(1);
  assert.deepEqual(started, ['A', 'B'], 'one per sample');
  await h.tick(1);
  assert.deepEqual(started, ['A', 'B', 'C']);
  assert.deepEqual(told, ['b', 'c']);
  assert.deepEqual(h.loads().at(-1)!.load.queue, []);
});

test('admission: a queued spawn that fails reports the error instead of throwing', async () => {
  const h = harness();
  h.set(raw(20));
  await h.tick(2);
  const errs: string[] = [];
  await h.guard.admit({ kind: 'session', label: 'X', workspaceId: null }, async () => { throw new Error('no folder'); }, (_r, e) => errs.push(e?.message ?? ''));
  h.set(raw(1));
  await h.tick(3);
  assert.deepEqual(errs, ['no folder']);
});

test('Pause all / Resume all: every agent paused, spawns held even at low load; Resume all overrides auto-pause until it drops', async () => {
  const h = harness();
  await h.tick(1);
  const sent = await h.guard.pauseAll();
  assert.deepEqual(sent, ['w1:p1', 'w1:p2', 'w1:p3']);
  assert.match(h.sent[0]!.text, /^\[shephrd\] The user paused all agents: pause heavy work/);
  const q = await h.guard.admit({ kind: 'session', label: 'Held', workspaceId: 'w1' }, async () => 'x');
  assert.equal(q.queued, true);
  await h.tick(3);
  assert.equal(h.loads().at(-1)!.load.queue.length, 1, 'Pause all holds the queue whatever the load');
  assert.equal(h.sent.length, 3, 'and no resume goes out by itself');

  const resumed = await h.guard.resumeAllManual();
  assert.deepEqual(resumed, ['w1:p1', 'w1:p2', 'w1:p3']);
  assert.equal(h.loads().at(-1)!.load.queue.length, 0, 'Resume all starts the queue');
  assert.equal(h.loads().at(-1)!.load.manualPause, false);

  // Overloaded, then Resume all: no pausing again until the level drops.
  h.set(raw(20));
  await h.tick(2);
  const before = h.sent.length;
  await h.guard.resumeAllManual();
  h.sent.length = before;
  await h.tick(3);
  assert.equal(h.sent.length, before, 'overridden: no new pause messages while it stays overloaded');
  const passed = await h.guard.admit({ kind: 'session', label: 'Now', workspaceId: 'w1' }, async () => 'now');
  assert.equal(passed.queued, false);
});

test('enabled: false only watches: no messages, nothing queued', async () => {
  const h = harness({ enabled: false });
  h.set(raw(20));
  await h.tick(3);
  assert.equal(h.guard.level, 'overloaded');
  assert.equal(h.sent.length, 0);
  const r = await h.guard.admit({ kind: 'session', label: 'A', workspaceId: 'w1' }, async () => 'a');
  assert.equal(r.queued, false);
});

test('a pane that is gone is skipped, not counted as paused', async () => {
  const h = harness({ agents: [{ paneId: 'gone', name: 'x', status: 'working', cwd: '/' }] });
  h.set(raw(20, { panes: [{ paneId: 'gone', agent: null, cpu: 500, rssBytes: 1, processes: {} }] }));
  await h.tick(2);
  assert.deepEqual(h.loads().at(-1)!.load.paused, []);
});

test('disk card: names the biggest regenerable folders, never deletes; dismiss holds until the condition changes', async () => {
  const h = harness();
  h.set(raw(2, { disk: { path: '/', freeBytes: 6 * GB, totalBytes: 460 * GB } }));
  await h.tick(1);
  await new Promise((r) => setImmediate(r));
  let card = h.cards().find((c) => c.id === 'system:disk')!;
  assert.equal(card.kind, 'system');
  assert.equal(card.workspaceId, 'system');
  assert.equal(card.title, 'Disk is almost full: 6.0 GB free');
  assert.match(card.summary, /40\.0 GB Xcode DerivedData/);
  assert.match(card.summary, /never deletes anything/);
  assert.deepEqual(card.actions, ['dismiss']);
  const firstAt = card.at;
  await h.tick(1);
  assert.equal(h.guard.cards()[0]!.at, firstAt, 'a card keeps the time it first appeared');

  assert.equal(h.guard.dismiss('system:disk'), true);
  await h.tick(1);
  assert.equal(h.guard.cards().length, 0, 'dismissed while it is the same');
  // Under the critical line: the card is back (and the level is overloaded).
  h.set(raw(2, { disk: { path: '/', freeBytes: 2 * GB, totalBytes: 460 * GB } }));
  await h.tick(1);
  card = h.guard.cards().find((c) => c.id === 'system:disk')!;
  assert.match(card.summary, /builds are paused/);
  // Space freed: the card goes.
  h.set(raw(2));
  await h.tick(1);
  assert.equal(h.guard.cards().length, 0);
  assert.equal(h.guard.dismiss('system:disk'), false);
});

test('simulator hygiene: more than one booted, or one with no lock holder, is reported (no kill)', async () => {
  const h = harness();
  h.set(raw(2, { simulators: 2, lockHeld: true }));
  await h.tick(1);
  assert.equal(h.guard.cards()[0]!.title, '2 iOS simulators are running');
  assert.deepEqual(h.guard.snapshot().warnings, ['2 iOS simulators are booted (the rule is 1)']);
  h.set(raw(2, { simulators: 1, lockHeld: false }));
  await h.tick(1);
  assert.equal(h.guard.cards()[0]!.title, 'A simulator is running without the lock');
  assert.match(h.guard.cards()[0]!.summary, /Shephrd only reports this/);
  h.set(raw(2, { simulators: 1, lockHeld: true }));
  await h.tick(1);
  assert.equal(h.guard.cards().length, 0);
  assert.equal(h.sent.length, 0);
});

test('contextLine: the level on every turn, and what to do about it', async () => {
  const h = harness();
  await h.tick(1);
  assert.equal(h.guard.contextLine(), '## Mac load: ok · load 2.0 on 10 cores · disk 100.0 GB free');
  h.set(raw(20));
  await h.tick(2);
  await h.guard.admit({ kind: 'session', label: 'Share links', workspaceId: 'w1' }, async () => 'x');
  const line = h.guard.contextLine();
  assert.match(line, /^## Mac load: overloaded \(load 2\.0×\/core\) · load 20\.0 on 10 cores/);
  assert.match(line, /hold off spawning: spawn_session and start_project queue/);
  assert.match(line, /1 agent\(s\) asked to pause heavy work/);
  assert.match(line, /1 queued: "Share links"/);
});

test('the app relays thermal state: serious makes it overloaded without pmset', async () => {
  const h = harness();
  h.guard.setAppThermal('serious');
  await h.tick(2);
  assert.equal(h.guard.level, 'overloaded');
  const l = h.guard.snapshot();
  assert.deepEqual(l.thermal, { state: 'serious', source: 'app', speedLimit: null });
  assert.deepEqual(l.reasons, ['thermal serious']);
});

// ---- orphaned heavy work ------------------------------------------------------------------

const H22 = 22 * 3600;
/**
 * The incident, as `ps` printed it: a full `node --test src/**\/*.test.ts` in a closed Session's scratch copy, 22 h old.
 * Its shell exited (the run's parent is launchd, pid 1), and its workers carry a pane that is gone. Next to it: a live
 * agent's swift build, a dev server (busy but not tests), a booted simulator, a young orphan, and the server itself.
 */
const INCIDENT_PS = [
  `  100     1    90 22:00:05   0.5  60000 /opt/homebrew/bin/node`,
  `  101   100    90 22:00:04 120.0 300000 /opt/homebrew/bin/node`,
  `  102   100    90 22:00:04 120.0 300000 /opt/homebrew/bin/node`,
  `  103   100    90 22:00:04 120.0 300000 /opt/homebrew/bin/node`,
  `  104   100    90 22:00:03 120.0 300000 /opt/homebrew/bin/node`,
  `  200   199   199    05:00 200.0 400000 /x/usr/bin/swift-frontend`,
  `  199   198   199    05:10   0.0   1000 /bin/zsh`,
  `  300     1   300 3-01:00:00  80.0  90000 /opt/homebrew/bin/node`,
  `  400     1   400 1-00:00:00  30.0  90000 /usr/lib/launchd_sim`,
  `  500     1   500    10:00  90.0  50000 /usr/bin/xcodebuild`,
  `  600     1   600 2-00:00:00  95.0  90000 /opt/homebrew/bin/node`,
  `  601   600   600 2-00:00:00  95.0  90000 /opt/homebrew/bin/node`,
].join('\n');
const INCIDENT_ENV = new Map<number, string>([
  [100, 'node --test src/**/*.test.ts HERDR_PANE_ID=w7:gone PATH=/bin'],
  [101, 'node --test-isolation=process src/a.test.ts HERDR_PANE_ID=w7:gone'],
  [102, 'node --test-isolation=process src/b.test.ts HERDR_PANE_ID=w7:gone'],
  [103, 'node --test-isolation=process src/c.test.ts HERDR_PANE_ID=w7:gone'],
  [104, 'node --test-isolation=process src/d.test.ts HERDR_PANE_ID=w7:gone'],
  [200, '/x/swift-frontend -frontend -c a.swift HERDR_PANE_ID=w1:p1'],
  [300, 'node dev-server.js'],
  [400, 'launchd_sim'],
  [500, 'xcodebuild test'],
  [600, 'node src/index.ts'],
  [601, 'node --test src/self.test.ts'],
]);

function incidentGroups() {
  const rows = parsePs(INCIDENT_PS);
  return heavyGroups(rows, rows.filter((r) => r.name !== 'zsh'), INCIDENT_ENV, 600);
}

test('orphans: ps parsing (ppid, pgid, etime), lstart, and durations', () => {
  const [r] = parsePs('  100     1    90 22:00:05   0.5  60000 /opt/homebrew/bin/node');
  assert.deepEqual(r, { pid: 100, ppid: 1, pgid: 90, elapsedSec: H22 + 5, cpu: 0.5, rssBytes: 60000 * 1024, name: 'node' });
  assert.equal(parseEtime('3-01:00:00'), 3 * 86400 + 3600);
  assert.equal(parseEtime('05:10'), 310);
  assert.equal(parseEtime('junk'), 0);
  const d = parseDescribe('  100    90 Wed Nov 25 16:58:42 2026     node --test src/**/*.test.ts\n');
  assert.deepEqual(d.get(100), { pgid: 90, startedAt: 'Wed Nov 25 16:58:42 2026', command: 'node --test src/**/*.test.ts' });
  assert.equal(duration(45 * 60), '45 min');
  assert.equal(duration(H22 + 5), '22 h');
  assert.equal(duration(3 * 86400), '3 d');
});

test('orphans: the 22 h test run is found by its dead pane and by its launchd parent; live, young, simulators and servers are not', () => {
  const groups = incidentGroups();
  const run = groups.find((g) => g.pgid === 90)!;
  assert.deepEqual({ pid: run.pid, ppid: run.ppid, label: run.label, cpu: run.cpu, processes: run.processes, elapsedSec: run.elapsedSec, paneIds: run.paneIds }, { pid: 100, ppid: 1, label: 'node --test', cpu: 480, processes: 4, elapsedSec: H22 + 5, paneIds: ['w7:gone'] }, 'the top is the run itself (its parent is outside the group), its workers summed');
  assert.ok(!groups.some((g) => g.pgid === 300), 'a busy dev server is not test or build work');
  assert.ok(!groups.some((g) => g.pgid === 400), 'simulators are the simulator card’s');
  assert.ok(!groups.some((g) => g.pgid === 600), 'never the server’s own process group');

  const live = new Set(['w1:p1']);
  const found = findOrphans(groups, live, T);
  assert.deepEqual(found.map((f) => [f.group.pgid, f.why]), [[90, 'pane-gone']], 'the live swift build and the 10-minute xcodebuild are left alone');
  // Fleet not known yet: a pane can't be called gone, but launchd as the parent still counts once there is no pane.
  assert.deepEqual(findOrphans(groups, null, T).map((f) => f.group.pgid), []);
  const noPane = groups.map((g) => (g.pgid === 90 ? { ...g, paneIds: [] } : g));
  assert.deepEqual(findOrphans(noPane, null, T).map((f) => [f.group.pgid, f.why]), [[90, 'launchd']]);
  assert.deepEqual(findOrphans(noPane, live, { ...T, orphanMinAgeSec: 5 * 60 }).map((f) => f.group.pgid), [90, 500], 'a lower age makes the launchd xcodebuild count');
  // The pane coming back (a reopened Session) makes it that agent's again.
  assert.deepEqual(findOrphans(groups, new Set(['w7:gone']), T), []);
});

function stubProcs(over: Partial<OrphanProcs> = {}) {
  const signals: number[] = [];
  const procs: OrphanProcs = {
    describe: async (pids) => new Map(pids.map((p) => [p, { startedAt: 'Tue Nov 24 18:58:37 2026', command: 'node --test src/**/*.test.ts', cwd: '/u/x/fix-pr-card-images-18eb/scratchpad/headcopy/server' }])),
    identity: async () => ({ pgid: 90, startedAt: 'Tue Nov 24 18:58:37 2026' }),
    selfPgid: async () => 600,
    signal: (t) => void signals.push(t),
    ...over,
  };
  return { procs, signals };
}

test('orphans: a card with Stop and the context line; nothing is messaged or stopped on its own', async () => {
  const { procs, signals } = stubProcs();
  const h = harness({ procs });
  h.set(raw(30, { groups: incidentGroups() }));
  await h.tick(6);
  assert.equal(h.guard.level, 'overloaded');
  assert.ok(!h.sent.some((s) => s.paneId === 'w7:gone'), 'no message to a pane that is gone');
  assert.deepEqual(signals, [], 'never stopped without the user');
  const c = h.cards().find((x) => x.id === 'system:orphan:90')!;
  assert.ok(c, 'the orphan card is up');
  assert.equal(c.kind, 'system');
  assert.equal(c.title, 'Orphaned heavy work: node --test · running 22 h');
  assert.match(c.summary, /^Orphaned heavy work: node --test src\/\*\*\/\*\.test\.ts · running 22 h · \/u\/x\/fix-pr-card-images-18eb\/scratchpad\/headcopy\/server\. It was started from agent pane w7:gone, which is gone/);
  assert.match(c.summary, /Stop sends SIGTERM to that process group; Shephrd never stops anything on its own\./);
  assert.deepEqual(c.actions, ['stop', 'dismiss']);
  assert.equal(c.orphan!.pgid, 90);
  assert.equal(c.orphan!.cpu, 480);
  assert.equal(c.headline, 'A node --test run has gone 22 h at 480 % CPU with no agent to pause it. Stop it if nobody needs it.');
  assert.equal(h.guard.snapshot().orphans.length, 1);
  assert.match(h.guard.contextLine(), /\n- orphaned heavy work \(no live agent pane; only the user can stop it, from its card\): node --test src\/\*\*\/\*\.test\.ts · running 22 h · \/u\/x\/.*headcopy\/server · 480 % CPU/);

  // Dismissed: stays away while it's the same process.
  assert.equal(h.guard.dismiss('system:orphan:90'), true);
  await h.tick(2);
  assert.ok(!h.cards().some((x) => x.id === 'system:orphan:90'));
});

test('orphans: Stop sends SIGTERM to the process group once, and only to the process the card showed', async () => {
  const a = stubProcs();
  const h = harness({ procs: a.procs });
  h.set(raw(2, { groups: incidentGroups() }));
  await h.tick(1);
  const r = await h.guard.stopOrphan(90);
  assert.deepEqual([r.ok, r.signalled, r.error], [true, 'group', null]);
  assert.deepEqual(a.signals, [-90]);
  assert.ok(!h.cards().some((x) => x.id === 'system:orphan:90'), 'the card goes at once');
  assert.equal((await h.guard.stopOrphan(90)).ok, false, 'not an orphan any more until the next sample');
  assert.equal((await h.guard.stopOrphan(200)).ok, false, 'a live agent’s build is never stoppable');
  assert.deepEqual(a.signals, [-90]);

  // The pid now belongs to a different process (reused): refused.
  const b = stubProcs({ identity: async () => ({ pgid: 90, startedAt: 'Wed Nov 25 09:00:00 2026' }) });
  const h2 = harness({ procs: b.procs });
  h2.set(raw(2, { groups: incidentGroups() }));
  await h2.tick(1);
  const r2 = await h2.guard.stopOrphan(90);
  assert.equal(r2.ok, false);
  assert.match(r2.error!, /another process/);
  assert.deepEqual(b.signals, []);

  // The server's own group (never a candidate, but if it were): only the top pid, never the group.
  const c = stubProcs({ selfPgid: async () => 90 });
  const h3 = harness({ procs: c.procs });
  h3.set(raw(2, { groups: incidentGroups() }));
  await h3.tick(1);
  assert.equal((await h3.guard.stopOrphan(90)).signalled, 'process');
  assert.deepEqual(c.signals, [100]);

  // Already gone: no signal, the card goes.
  const d = stubProcs({ identity: async () => null });
  const h4 = harness({ procs: d.procs });
  h4.set(raw(2, { groups: incidentGroups() }));
  await h4.tick(1);
  assert.match((await h4.guard.stopOrphan(90)).error!, /already exited/);
  assert.deepEqual(d.signals, []);
});

// ---- wake from sleep -------------------------------------------------------------------------

/** The wake burst the Mac showed: 1-minute load 50 on 10 cores, with little real work (the default panes use 2.4 cores). */
const burst = () => raw(50);

test('wake: a load spike right after a sleep gap does not make the Mac overloaded', async () => {
  const h = harness();
  await h.tick(2);
  h.sleep(40 * 60_000);
  h.set(burst());
  await h.tick(6);
  assert.equal(h.guard.level, 'ok');
  assert.deepEqual(h.sent, [], 'nobody was told to pause');
});

test('wake: critical memory, serious thermal or a full disk still overload inside the window', async () => {
  for (const extra of [{ memory: 'critical' as const }, { disk: { path: '/', freeBytes: 1 * GB, totalBytes: 460 * GB } }]) {
    const h = harness();
    await h.tick(1);
    h.sleep(10 * 60_000);
    h.set(raw(50, extra));
    await h.tick(2);
    assert.equal(h.guard.level, 'overloaded');
    assert.ok(h.sent.length > 0);
  }
  const h = harness();
  (h.guard as unknown as { deps: GuardDeps }).deps.thermal = async () => ({ state: 'serious', speedLimit: 70 });
  await h.tick(1);
  h.sleep(10 * 60_000);
  h.set(burst());
  await h.tick(2);
  assert.equal(h.guard.level, 'overloaded', 'thermal is still reported and counted after a thermal-emergency wake');
});

test('wake: heavy pane CPU that is really using the cores still overloads inside the window', async () => {
  const h = harness();
  await h.tick(1);
  h.sleep(10 * 60_000);
  // 14 cores of real work from the panes on a 10-core Mac (1.4×/core), above the 1.25 line.
  h.set(raw(50, { panes: [{ paneId: 'w1:p1', agent: null, cpu: 1400, rssBytes: 1, processes: { 'swift-frontend': 14 } }] }));
  await h.tick(1);
  assert.equal(h.guard.level, 'ok', 'one sample is not sustained');
  await h.tick(1);
  assert.equal(h.guard.level, 'overloaded');
});

test('no sleep gap: sustained high load overloads as before', async () => {
  const h = harness();
  h.set(burst());
  await h.tick(1);
  assert.equal(h.guard.level, 'ok');
  await h.tick(1);
  assert.equal(h.guard.level, 'overloaded');
});

test('wake: a slow tick (wall and monotonic both late) is not a wake', async () => {
  const h = harness();
  await h.tick(1);
  h.set(burst());
  await h.lateTick(5 * 60_000);
  await h.tick(1);
  assert.equal(h.guard.level, 'overloaded');
});

test('wake: after the window the normal rules resume, and a genuinely busy Mac goes overloaded', async () => {
  const h = harness();
  await h.tick(1);
  h.sleep(10 * 60_000);
  h.set(burst());
  await h.tick(WAKE_WINDOW_MS / SAMPLE_MS - 1);
  assert.equal(h.guard.level, 'ok', 'still inside the window');
  await h.tick(3);
  assert.equal(h.guard.level, 'overloaded', 'load 5×/core is still there when the window ends');
  // And a load that did decay stays fine.
  const calm = harness();
  await calm.tick(1);
  calm.sleep(10 * 60_000);
  calm.set(burst());
  await calm.tick(4);
  calm.set(raw(3));
  await calm.tick(WAKE_WINDOW_MS / SAMPLE_MS);
  assert.equal(calm.guard.level, 'ok');
});

const MEMINFO = (availKb: number) => `MemTotal:       16000000 kB\nMemFree:          200000 kB\nMemAvailable:   ${availKb} kB\nBuffers:           1000 kB\n`;
const PSI = (some: number, full: number) => `some avg10=${some.toFixed(2)} avg60=0.00 avg300=0.00 total=123\nfull avg10=${full.toFixed(2)} avg60=0.00 avg300=0.00 total=45\n`;

test('Linux: /proc/meminfo and PSI parse', () => {
  assert.equal(parseMeminfo(MEMINFO(8000000)), 50);
  assert.equal(parseMeminfo('MemTotal: 100 kB\n'), null);
  assert.deepEqual(parsePsi(PSI(12.5, 3.25)), { some: 12.5, full: 3.25 });
  assert.deepEqual(parsePsi('some avg10=1.00 avg60=0 avg300=0 total=1\n'), { some: 1, full: null });
});

test('Linux: memory level from available % and PSI', () => {
  assert.equal(linuxMemory(50, { some: 0, full: 0 }), 'normal');
  assert.equal(linuxMemory(14, null), 'warn');
  assert.equal(linuxMemory(50, { some: 11, full: 0 }), 'warn');
  assert.equal(linuxMemory(6, null), 'critical');
  assert.equal(linuxMemory(50, { some: 30, full: 6 }), 'critical');
  assert.equal(linuxMemory(null, null), null);
  const files = (m: string | null, p: string | null) => (f: string) => (f === '/proc/meminfo' ? m : f === '/proc/pressure/memory' ? p : null);
  assert.equal(readLinuxMemory(files(MEMINFO(1000000), null)), 'critical'); // 6.25 %, no PSI on this kernel
  assert.equal(readLinuxMemory(files(MEMINFO(12000000), PSI(0, 0))), 'normal');
  assert.equal(readLinuxMemory(files(null, null)), null);
});

test('Linux: memory fixtures drive busy / overloaded, same as macOS pressure', () => {
  const t = DEFAULT_THRESHOLDS;
  const at = (memory: ReturnType<typeof linuxMemory>): LoadSample => ({ load1: 0.1, cores: 4, memory, thermal: null, diskFreeBytes: 0 });
  assert.equal(classify(at(readLinuxMemory((f) => (f === '/proc/meminfo' ? MEMINFO(12000000) : null))), t, 'enter').level, 'ok');
  assert.equal(classify(at(readLinuxMemory((f) => (f === '/proc/meminfo' ? MEMINFO(2000000) : null))), t, 'enter').level, 'busy');
  assert.equal(classify(at(readLinuxMemory((f) => (f === '/proc/meminfo' ? MEMINFO(500000) : null))), t, 'enter').level, 'overloaded');
});
