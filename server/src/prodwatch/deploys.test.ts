import './test-isolate.ts';
import assert from 'node:assert/strict';
import { beforeEach, test } from 'node:test';
import { PRODWATCH_DEFAULT_SETTINGS, type Anomaly, type DataSource, type DataSourceKind, type ServerEvent } from '@shephrd/shared';
import type { ScanResult, Signal, SourceAdapter } from './adapters/types.ts';
import { HOUR_MS } from './baseline.ts';
import { DetectTriggers, mergeListener } from './triggers.ts';
import { getDeploy, listDeploys, WINDOW_GRACE_MS } from './deploys.ts';
import { fingerprint } from './fingerprint.ts';
import { ProdWatchScanner } from './scanner.ts';
import { bumpBudget, listAnomalies, listSources, setSettings, setSourceStatus, upsertSource } from './store.ts';

const T0 = Date.parse('2026-12-05T10:00:00Z');
const MIN = 60_000;
const SHA = 'abc1234def5678';
let seq = 0;

// One database for the whole file: retire what an earlier test connected so this test's scanner only sees its own sources.
const retireAll = () => {
  for (const s of listSources()) setSourceStatus(s.id, 'declined');
};
beforeEach(retireAll);
let idSeq = 0;

const mode = (m: 'off' | 'detect-only' | 'on', caps: Partial<typeof PRODWATCH_DEFAULT_SETTINGS.caps> = {}) => setSettings({ mode: m, caps: { ...PRODWATCH_DEFAULT_SETTINGS.caps, ...caps } });

/** A baseline that finished learning two days ago, 2 errors an hour for 48 hours, and a few fingerprints already seen. */
function learned(now: number, seen: string[] = []) {
  const hours: Record<string, number> = {};
  for (let h = Math.floor(now / HOUR_MS) - 48; h < Math.floor(now / HOUR_MS); h++) hours[h] = 2;
  return { learningSince: now - 2 * 24 * HOUR_MS, hours, seen, carded: {} };
}

const sentryFp = (signature: string) => fingerprint('sentry', 'new-error-group', signature);

function addSource(workspaceId: string, kind: DataSourceKind, over: Partial<DataSource> = {}): DataSource {
  return upsertSource({
    id: `dws-${process.pid}-${++seq}`,
    workspaceId,
    kind,
    status: 'connected',
    evidence: [],
    connection: { via: 'secret', ref: 'x' },
    cadenceMs: 6 * HOUR_MS, // so only a window (or the first scan of a fresh source) scans it
    lastScanAt: T0 - 10 * MIN,
    cursor: null,
    baseline: learned(T0),
    error: null,
    createdAt: T0 - 3 * 24 * HOUR_MS,
    ...over,
  });
}

interface Fake extends SourceAdapter {
  calls: number[];
}

function fake(kind: DataSourceKind, script: (call: number, now: number) => Partial<ScanResult> & { deploys?: unknown[] } | Error, over: Partial<SourceAdapter> = {}): Fake {
  const a: Fake = {
    kind,
    minIntervalMs: 60_000,
    defaultCadenceMs: 6 * HOUR_MS,
    external: false,
    calls: [],
    async scan(ctx: { now: number }): Promise<ScanResult> {
      const r = script(a.calls.length, ctx.now);
      a.calls.push(ctx.now);
      if (r instanceof Error) throw r;
      return { signals: [], cursor: null, errorCount: 0, ...r };
    },
    ...over,
  };
  return a;
}

const DEPLOY = { id: 'dpl_1', at: T0, sha: SHA, state: 'READY', target: 'production' };
const vercelOnce = () => fake('vercel', (call) => (call === 0 ? { deploys: [DEPLOY] } : {}));
const sig = (signature: string, over: Partial<Signal> = {}): Signal => ({ kind: 'new-error-group', signature, severity: 'medium', count: 1, evidence: [`boom ${signature}`], ...over });

function world(adapters: SourceAdapter[], clock: { now: number }, extra: Partial<ConstructorParameters<typeof ProdWatchScanner>[0]> = {}) {
  const events: ServerEvent[] = [];
  const make = () => new ProdWatchScanner({ adapters: () => new Map(adapters.map((a) => [a.kind, a])), now: () => clock.now, newId: () => `an-${process.pid}-${String(++idSeq).padStart(4, '0')}`, emit: (e) => events.push(e), ...extra });
  return { make, events, scanner: make() };
}

async function run(scanner: ProdWatchScanner, clock: { now: number }, untilMin: number) {
  for (let m = 0; m <= untilMin; m++) {
    clock.now = T0 + m * MIN;
    await scanner.tick();
  }
}

const wsAnomalies = (workspaceId: string): Anomaly[] => listAnomalies({ workspaceId });
const newWorkspace = () => `dww-${process.pid}-${++seq}`;

test('a deploy at T runs its windows at +5, +15 and +60 min, once each', async () => {
  mode('detect-only');
  const ws = newWorkspace();
  addSource(ws, 'vercel', { cadenceMs: 5 * MIN });
  addSource(ws, 'sentry');
  const vercel = vercelOnce();
  const sentry = fake('sentry', () => ({}));
  const clock = { now: T0 };
  const { scanner } = world([vercel, sentry], clock);

  await run(scanner, clock, 100);

  assert.deepEqual(sentry.calls, [T0 + 5 * MIN, T0 + 15 * MIN, T0 + 60 * MIN]);
  const [d] = listDeploys(ws);
  assert.equal(listDeploys(ws).length, 1);
  assert.equal(d!.kind, 'vercel-deploy');
  assert.equal(d!.ref, 'dpl_1');
  assert.equal(d!.sha, SHA);
  assert.deepEqual(d!.windowsDone, [5, 15, 60]);
});

test('a new error group after the deploy raises one anomaly naming the deploy; one already in the pre-deploy baseline does not', async () => {
  mode('detect-only');
  const ws = newWorkspace();
  addSource(ws, 'vercel', { cadenceMs: 5 * MIN });
  addSource(ws, 'sentry', { baseline: learned(T0, [sentryFp('old crash')]) });
  const sentry = fake('sentry', () => ({ signals: [sig('old crash'), sig('TypeError in checkout')], errorCount: 2 }));
  const clock = { now: T0 };
  const { scanner } = world([vercelOnce(), sentry], clock);

  await run(scanner, clock, 70);

  const found = wsAnomalies(ws);
  assert.equal(found.length, 1, 'three windows saw the same new group: one anomaly');
  const a = found[0]!;
  assert.equal(a.kind, 'new-error-group');
  assert.ok(a.summary.includes('TypeError in checkout'));
  assert.ok(a.evidenceRedacted.includes('regressionOf: abc1234'), JSON.stringify(a.evidenceRedacted));
  assert.ok(a.evidenceRedacted.some((l) => l.includes('after deploy abc1234, +5 min')));
});

test('an error-rate spike against the PRE-deploy baseline names the deploy and the window', async () => {
  mode('detect-only');
  const ws = newWorkspace();
  addSource(ws, 'vercel', { cadenceMs: 5 * MIN });
  const src = addSource(ws, 'sentry');
  // Quiet at +5 (3 errors: under the minimum sample), then 40 more by +15.
  const sentry = fake('sentry', (call) => ({ errorCount: [3, 40, 0][call] ?? 0 }));
  const clock = { now: T0 };
  const { scanner } = world([vercelOnce(), sentry], clock);

  await run(scanner, clock, 20);

  const found = wsAnomalies(ws);
  assert.equal(found.length, 1);
  assert.equal(found[0]!.kind, 'error-spike');
  assert.ok(found[0]!.evidenceRedacted.some((l) => l.includes('after deploy abc1234, +15 min') && l.includes('43 errors')), JSON.stringify(found[0]!.evidenceRedacted));
  // The snapshot is the baseline as it stood at the deploy: the 43 post-deploy errors are not in it.
  const d = listDeploys(ws)[0]!;
  assert.equal(d.pre[src.id]!.rate, 2);
  assert.equal(d.errors[src.id], 43);
});

test('errors under the floor or the minimum sample are no spike', async () => {
  mode('detect-only');
  const ws = newWorkspace();
  addSource(ws, 'vercel', { cadenceMs: 5 * MIN });
  addSource(ws, 'sentry');
  const sentry = fake('sentry', () => ({ errorCount: 1 }));
  const clock = { now: T0 };
  const { scanner } = world([vercelOnce(), sentry], clock);
  await run(scanner, clock, 70);
  assert.equal(wsAnomalies(ws).length, 0);
});

test('windows respect the day call cap: no scan, and the window is given up after its grace', async () => {
  mode('detect-only', { sourceCallsPerDay: 5 });
  const ws = newWorkspace();
  addSource(ws, 'vercel', { cadenceMs: 5 * MIN });
  addSource(ws, 'sentry');
  const vercel = fake('vercel', (call) => (call === 0 ? { deploys: [DEPLOY] } : {}), { external: false });
  const sentry = fake('sentry', () => ({ errorCount: 50 }), { external: true });
  bumpBudget('sourceCalls', 5, T0); // the day is spent
  const clock = { now: T0 };
  const { scanner } = world([vercel, sentry], clock);

  await run(scanner, clock, 100);

  assert.equal(sentry.calls.length, 0);
  assert.deepEqual(listDeploys(ws)[0]!.windowsDone, [5, 15, 60], 'given up, never run late');
  assert.equal(wsAnomalies(ws).length, 0);
  mode('detect-only');
});

test('windows respect backoff: a source that failed is not hit again by the next window', async () => {
  mode('detect-only');
  const ws = newWorkspace();
  addSource(ws, 'vercel', { cadenceMs: 5 * MIN });
  addSource(ws, 'sentry');
  const sentry = fake('sentry', () => new Error('503 upstream'));
  const clock = { now: T0 };
  const { scanner } = world([vercelOnce(), sentry], clock);

  await run(scanner, clock, 20);

  assert.deepEqual(sentry.calls, [T0 + 5 * MIN], 'the +15 window sits inside the backoff');
});

test('a window waits for the adapter minimum interval, then runs inside its grace', async () => {
  mode('detect-only');
  const ws = newWorkspace();
  addSource(ws, 'vercel', { cadenceMs: 5 * MIN });
  addSource(ws, 'sentry', { lastScanAt: T0 + 4 * MIN });
  const sentry = fake('sentry', () => ({}), { minIntervalMs: 3 * MIN });
  const clock = { now: T0 };
  const { scanner } = world([vercelOnce(), sentry], clock);

  await run(scanner, clock, 10);

  assert.deepEqual(sentry.calls, [T0 + 7 * MIN]);
  assert.ok(listDeploys(ws)[0]!.windowsDone.includes(5));
});

test('mode off records nothing and scans nothing; detect-only records anomalies but spawns nothing; on admits', async () => {
  const run3 = async (m: 'off' | 'detect-only' | 'on') => {
    retireAll();
    mode(m);
    const ws = newWorkspace();
    addSource(ws, 'vercel', { cadenceMs: 5 * MIN });
    addSource(ws, 'sentry');
    const sentry = fake('sentry', () => ({ signals: [sig('Boom in window')], errorCount: 1 }));
    const admitted: Anomaly[] = [];
    const clock = { now: T0 };
    const { scanner } = world([vercelOnce(), sentry], clock, { onAdmitted: (a) => void admitted.push(a) });
    await run(scanner, clock, 20);
    return { ws, sentry, admitted };
  };

  const off = await run3('off');
  assert.equal(listDeploys(off.ws).length, 0);
  assert.equal(off.sentry.calls.length, 0);
  assert.equal(wsAnomalies(off.ws).length, 0);

  const detect = await run3('detect-only');
  assert.equal(listDeploys(detect.ws).length, 1);
  assert.equal(wsAnomalies(detect.ws).length, 1);
  assert.equal(detect.admitted.length, 0);

  const on = await run3('on');
  assert.equal(on.admitted.length, 1);
  mode('detect-only');
});

test('baseline learning still applies: a new group after a deploy is learned silently, a crash group is not', async () => {
  mode('detect-only');
  const ws = newWorkspace();
  addSource(ws, 'vercel', { cadenceMs: 5 * MIN });
  addSource(ws, 'sentry', { baseline: { ...learned(T0), learningSince: T0 - HOUR_MS } });
  const sentry = fake('sentry', () => ({ signals: [sig('plain error'), sig('segfault', { crash: true })], errorCount: 2 }));
  const clock = { now: T0 };
  const { scanner } = world([vercelOnce(), sentry], clock);

  await run(scanner, clock, 10);

  const found = wsAnomalies(ws);
  assert.equal(found.length, 1);
  assert.ok(found[0]!.summary.includes('segfault'));
});

test('a Workspace shows at most its card cap of new anomalies a day, windows included', async () => {
  mode('detect-only', { cardsPerWorkspacePerDay: 1 });
  const ws = newWorkspace();
  addSource(ws, 'vercel', { cadenceMs: 5 * MIN });
  addSource(ws, 'sentry');
  const sentry = fake('sentry', () => ({ signals: [sig('first'), sig('second')], errorCount: 2 }));
  const clock = { now: T0 };
  const { scanner } = world([vercelOnce(), sentry], clock);
  await run(scanner, clock, 10);
  const found = wsAnomalies(ws);
  assert.equal(found.length, 2);
  assert.equal(found.filter((a) => a.cooldownUntil !== null).length, 1);
  mode('detect-only');
});

test('a server restart neither re-runs a window already done nor records the deploy twice', async () => {
  mode('detect-only');
  const ws = newWorkspace();
  addSource(ws, 'vercel', { cadenceMs: 5 * MIN });
  addSource(ws, 'sentry');
  const sentry = fake('sentry', () => ({}));
  // This Vercel fake keeps reporting the same deployment on every scan.
  const vercel = fake('vercel', () => ({ deploys: [DEPLOY] }));
  const clock = { now: T0 };
  const w = world([vercel, sentry], clock);
  await run(w.scanner, clock, 16);
  assert.deepEqual(sentry.calls, [T0 + 5 * MIN, T0 + 15 * MIN]);

  const restarted = w.make(); // a fresh scanner over the same database
  for (let m = 17; m <= 70; m++) {
    clock.now = T0 + m * MIN;
    await restarted.tick();
  }
  assert.deepEqual(sentry.calls, [T0 + 5 * MIN, T0 + 15 * MIN, T0 + 60 * MIN]);
  assert.equal(listDeploys(ws).length, 1);
  assert.deepEqual(listDeploys(ws)[0]!.windowsDone, [5, 15, 60]);
});

test('a merge into the default branch is recorded once and runs the same windows', async () => {
  mode('detect-only');
  const ws = newWorkspace();
  addSource(ws, 'sentry');
  const sentry = fake('sentry', () => ({}));
  const clock = { now: T0 };
  const { scanner } = world([sentry], clock);

  assert.equal(scanner.recordMerge(ws, { ref: 'merge1234567', sha: 'merge1234567', at: T0 }), true);
  assert.equal(scanner.recordMerge(ws, { ref: 'merge1234567', sha: 'merge1234567', at: T0 }), false);
  await run(scanner, clock, 70);

  assert.equal(listDeploys(ws)[0]!.kind, 'merge');
  assert.deepEqual(sentry.calls, [T0 + 5 * MIN, T0 + 15 * MIN, T0 + 60 * MIN]);

  mode('off');
  assert.equal(scanner.recordMerge(newWorkspace(), { ref: 'zzz', sha: null, at: clock.now }), false);
  mode('detect-only');
});

test('a deploy too old to have a window left is not recorded', async () => {
  mode('detect-only');
  const ws = newWorkspace();
  addSource(ws, 'vercel', { cadenceMs: 5 * MIN });
  const old = { ...DEPLOY, id: 'dpl_old', at: T0 - 2 * HOUR_MS };
  const clock = { now: T0 };
  const { scanner } = world([fake('vercel', () => ({ deploys: [old] }))], clock);
  await run(scanner, clock, 2);
  assert.equal(listDeploys(ws).length, 0);
  assert.ok(WINDOW_GRACE_MS > 0);
});

test('a fake secret in logs or a deploy id never reaches the deploy row, the evidence or the SSE', async () => {
  mode('detect-only');
  const secret = 'ghp_abcdefghijklmnopqrstuvwxyz0123456789';
  const ws = newWorkspace();
  addSource(ws, 'vercel', { cadenceMs: 5 * MIN });
  addSource(ws, 'sentry');
  const dirty = { ...DEPLOY, id: `dpl_1 token=${secret}`, sha: null };
  const sentry = fake('sentry', () => ({ signals: [sig('leaky', { evidence: [`Authorization: Bearer ${secret} failed`] })], errorCount: 40 }));
  const clock = { now: T0 };
  const { scanner, events } = world([fake('vercel', (c) => (c === 0 ? { deploys: [dirty] } : {})), sentry], clock);

  await run(scanner, clock, 20);

  const everything = JSON.stringify([listDeploys(ws), wsAnomalies(ws), events]);
  assert.ok(wsAnomalies(ws).length >= 1);
  assert.ok(!everything.includes(secret), `the secret reached stored or published state: ${everything.slice(Math.max(0, everything.indexOf(secret) - 200), everything.indexOf(secret) + 80)}`);
  assert.ok(!everything.includes('abcdefghijklmnopqrstuvwxyz0123456789'));
});

test('DetectTriggers: first poll rescans (daily), then at most every 5 min, with the daily pass once a day', () => {
  mode('detect-only');
  const calls: [string, string][] = [];
  const carded: string[] = [];
  const t = new DetectTriggers({
    workspaces: () => [{ id: 'w1', root: '/r1' }, { id: 'w2', root: null }],
    rescan: ((id: string, _root: string, trigger: string) => {
      calls.push([id, trigger]);
      return { rescanned: true, why: 'x', result: null };
    }) as never,
    rescanned: (id) => void carded.push(id),
  });
  t.onTick(T0);
  t.onTick(T0 + MIN);
  t.onTick(T0 + 5 * MIN);
  t.onTick(T0 + 25 * HOUR_MS);
  t.onMerge('w1', T0 + 26 * HOUR_MS);
  assert.deepEqual(calls, [['w1', 'daily'], ['w1', 'poll'], ['w1', 'daily'], ['w1', 'merge']]);
  assert.deepEqual(carded, ['w1', 'w1', 'w1', 'w1']);
  mode('off');
  t.onMerge('w1', T0);
  assert.equal(calls.length, 4, 'mode off: no merge rescan');
  mode('detect-only');
});

test('mergeListener: only a PR merged into the Workspace default branch of its own repo, once', async () => {
  const merged: [string, string][] = [];
  const listener = mergeListener({
    workspaces: () => [{ id: 'w1', root: '/r1' }, { id: 'w2', root: '/r2' }],
    repos: async (root) => new Set(root === '/r1' ? ['acme/app'] : ['acme/other']),
    defaultBranch: async () => 'main',
    merged: (id, ev) => void merged.push([id, ev.ref]),
  });
  const pr = (over: object) => ({ url: 'https://github.com/acme/app/pull/1', repo: 'Acme/App', base: 'main', ...over }) as never;
  listener(pr({}), { at: T0, sha: 'sha1' });
  listener(pr({}), { at: T0, sha: 'sha1' }); // read again later
  listener(pr({ base: 'feat/x' }), { at: T0, sha: 'sha2' });
  listener(pr({ repo: 'someone/else' }), { at: T0, sha: 'sha3' });
  await new Promise((r) => setTimeout(r, 20));
  assert.deepEqual(merged, [['w1', 'sha1']]);
  assert.equal(getDeploy('none'), null);
});
