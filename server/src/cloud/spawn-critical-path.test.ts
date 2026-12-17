import assert from 'node:assert/strict';
import { test } from 'node:test';
import fs from 'node:fs';
import path from 'node:path';
import { config } from '../config.ts';
import { SpawnTimer } from '../workspace-agent/spawn-timing.ts';
import { CloudBoxes, CloudError } from './lifecycle.ts';
import { FakeProvider } from './provider.ts';

/**
 * How long a cloud start keeps the agent waiting, on a virtual clock: every delay is injected, so the numbers are exact and
 * the same on every machine. Enrichment, create and the fixed cost of an exec are the production figures (seconds);
 * `npm` is this repo's `npm ci` as measured on the server with a warm cache; git, plugin and skills are assumptions.
 */
const COST = { enrich: 20, create: 8, exec: 1.55, git: 3, npm: 14, plugin: 5, skills: 2 };

class VirtualClock {
  now = 0;
  private timers: { at: number; go: () => void }[] = [];
  sleep = (units: number) => new Promise<void>((go) => void this.timers.push({ at: this.now + units, go }));
  /** Run `work` to its end: whenever nothing is left to do, jump to the next timer. */
  async run<T>(work: Promise<T>): Promise<T> {
    let over = false;
    const end = () => void (over = true);
    work.then(end, end);
    for (;;) {
      for (let i = 0; i < 5; i++) await new Promise((r) => setImmediate(r));
      if (over) return work;
      this.timers.sort((a, b) => a.at - b.at);
      const next = this.timers.shift();
      assert.ok(next, 'stuck: nothing left to wait for');
      this.now = next.at;
      next.go();
    }
  }
}

const OK = { code: 0, stdout: 'SHEPHRD_PREWORK_OK\n', stderr: '' };
const input = (brief: string | Promise<string>, timer?: SpawnTimer) => ({ sessionId: 'r_1', workspaceId: 'wH', repo: 'acme/app', branch: 'feat/x-1abc', base: 'main', brief, timer });
const starts = (script: string) => script.includes('tmux new-session');

/** Boxes whose create and execs take the modelled time; `launchedAt` is when Claude Code starts (the end of its script). */
function world(clock: VirtualClock, cost = COST) {
  const p = new FakeProvider();
  const create = p.create.bind(p);
  p.create = async (o) => (await clock.sleep(cost.create), create(o));
  const seen = { launchedAt: -1, execs: 0 };
  const inBox = (s: string) => {
    if (!s.includes('ensure_tmux')) return 0;
    const side = s.includes('plugin_job=$!');
    const npm = s.includes('elif [ 1 = 1 ]') ? 0 : cost.npm;
    return cost.git + npm + (side ? Math.max(cost.plugin, cost.skills) : cost.plugin + cost.skills);
  };
  p.handlers.push({
    match: 'SHEPHRD_PREWORK_OK',
    reply: async (_b, s) => {
      seen.execs++;
      await clock.sleep(cost.exec + inBox(s));
      if (starts(s)) seen.launchedAt = clock.now;
      return OK;
    },
  });
  const boxes = new CloudBoxes(p, { caps: () => ({ maxBoxes: 4, dailyUsd: 5 }), settings: () => ({ snapshot: 's', template: null, vcpus: 2, memMib: 4096, autoSuspendMin: 10, deleteAfterHours: 48 }), nomac: async () => null, skills: () => [] });
  return { p, boxes, seen };
}

async function launchTime(how: 'serial' | 'overlapped', cost = COST): Promise<{ at: number; execs: number; timer: SpawnTimer }> {
  const clock = new VirtualClock();
  const { boxes, seen } = world(clock, cost);
  const timer = new SpawnTimer(() => clock.now);
  const enrich = () => clock.sleep(cost.enrich).then(() => 'brief');
  // `serial`: the old order, the brief finished before anything else. `overlapped`: what sessions.ts does now.
  await clock.run(how === 'serial' ? enrich().then((b) => boxes.start(input(b, timer))) : boxes.start(input(enrich(), timer)));
  return { at: Math.round(seen.launchedAt * 100) / 100, execs: seen.execs, timer };
}

test('critical path (simulated): the brief no longer stands in front of the box', async () => {
  const before = await launchTime('serial');
  const now = await launchTime('overlapped');
  // serial: enrich 20 + create 8 + exec 1.55 + setup (git 3 + max(plugin 5, skills 2)).
  assert.deepEqual([before.at, before.execs], [37.55, 1]);
  // overlapped: the box is ready at 8 + 1.55 + 8 = 17.55, the brief at 20, then one launch exec.
  assert.deepEqual([now.at, now.execs], [21.55, 2]);
  assert.deepEqual(now.timer.stages.map((s) => [s.name, s.at, Math.round(s.ms! * 100) / 100]), [['create', 0, 8], ['setup', 8, 9.55], ['launch', 20, 1.55]]);
});

test('critical path (simulated): triage still stands in front of the box, so past 2.45 it adds to the total', async () => {
  // Enrichment begins with the spawn, the box only once the intake gate has answered (a model call, 8 at most).
  const at = async (triage: number) => {
    const clock = new VirtualClock();
    const { boxes, seen } = world(clock);
    const brief = clock.sleep(COST.enrich).then(() => 'brief');
    await clock.run(clock.sleep(triage).then(() => boxes.start(input(brief))));
    return Math.round(seen.launchedAt * 100) / 100;
  };
  assert.deepEqual([await at(2), await at(5), await at(8)], [21.55, 24.1, 27.1]);
});

test('critical path (simulated): when the brief is the fast part, the extra exec is all it can cost', async () => {
  const quick = { ...COST, enrich: 9 };
  assert.equal((await launchTime('serial', quick)).at, 26.55);
  assert.equal((await launchTime('overlapped', quick)).at, 19.1);
  // Written before the box exists: one exec, as ever.
  const instant = { ...COST, enrich: 1 };
  const r = await launchTime('overlapped', instant);
  assert.deepEqual([r.at, r.execs], [17.55, 1]);
});

test('several Sessions at once (simulated): creates overlap, and the cap still holds', async () => {
  const clock = new VirtualClock();
  const { boxes, p } = world(clock);
  const all = await clock.run(Promise.allSettled([1, 2, 3, 4, 5].map((n) => boxes.start({ ...input('b'), sessionId: `r_${n}` }))));
  assert.deepEqual(all.map((r) => r.status), ['fulfilled', 'fulfilled', 'fulfilled', 'fulfilled', 'rejected']);
  assert.equal(((all[4] as PromiseRejectedResult).reason as CloudError).status, 429);
  assert.equal(p.calls.filter((c) => c.op === 'create').length, 4);
  // One after the other the fourth agent started at 4 × 8 + 9.55 = 41.55; now all four do at the same time.
  assert.equal(Math.round(clock.now * 100) / 100, 17.55);
});

test('a start refused only by a create under way waits for it: the slot of a failed create is used, not lost', async () => {
  const clock = new VirtualClock();
  const { boxes, p } = world(clock);
  const create = p.create.bind(p);
  p.create = async (o) => {
    const box = await create(o);
    if (o.name !== 'shephrd-r-1') return box;
    p.boxes.delete(box.id);
    throw new Error('no capacity');
  };
  const all = await clock.run(Promise.allSettled([1, 2, 3, 4, 5].map((n) => boxes.start({ ...input('b'), sessionId: `r_${n}` }))));
  assert.deepEqual(all.map((r) => r.status), ['rejected', 'fulfilled', 'fulfilled', 'fulfilled', 'fulfilled']);
  assert.equal(p.boxes.size, 4);
});

test('two starts of one Session at once: the second meets the finished box, never removes a half-made one', async () => {
  const clock = new VirtualClock();
  const { boxes, p } = world(clock);
  const [a, b] = await clock.run(Promise.all([boxes.start(input('b')), boxes.start(input('b'))]));
  assert.equal(a!.box.id, b!.box.id);
  assert.equal(p.calls.filter((c) => c.op === 'remove').length, 0);
});

test('npm ci in front of the agent costs its whole length; SHEPHRD_CLOUD_DEPS=foreground brings that back', async () => {
  process.env.SHEPHRD_CLOUD_DEPS = 'foreground';
  try {
    assert.equal((await launchTime('serial')).at, 51.55);
  } finally {
    delete process.env.SHEPHRD_CLOUD_DEPS;
  }
});

/** A start whose brief is in the test's hands; unhandled rejections fail a `node --test` file, so each case also proves there are none. */
function pending(tweak: (p: FakeProvider) => void = () => {}) {
  const p = new FakeProvider();
  tweak(p);
  p.handlers.push({ match: 'SHEPHRD_UPLOAD_EOF', reply: () => ({ code: 0, stdout: 'SHEPHRD_UPLOAD_OK\n', stderr: '' }) }, { match: 'SHEPHRD_PREWORK_OK', reply: () => OK });
  const boxes = new CloudBoxes(p, { caps: () => ({ maxBoxes: 1, dailyUsd: 5 }), settings: () => ({ snapshot: 's', template: null, vcpus: 2, memMib: 4096, autoSuspendMin: 10, deleteAfterHours: 48 }), nomac: async () => null, skills: () => [] });
  let write = (_: string) => {}, fail = (_: Error) => {};
  const brief = new Promise<string>((a, b) => ((write = a), (fail = b)));
  return { p, boxes, brief, write, fail, scripts: () => p.calls.filter((c) => c.op === 'exec').map((c) => String(c.args[1])) };
}
const settle = async () => {
  for (let i = 0; i < 10; i++) await new Promise((r) => setImmediate(r));
};

test('the box is made and prepared before the brief exists, and no agent starts without it', async () => {
  const s = pending();
  const started = s.boxes.start(input(s.brief));
  await settle();
  assert.equal(s.p.boxes.size, 1);
  assert.equal(s.scripts().length, 1);
  assert.ok(!starts(s.scripts()[0]!) && !s.scripts()[0]!.includes('brief.md'));
  s.write('The brief');
  await started;
  assert.equal(s.scripts().length, 2);
  assert.ok(starts(s.scripts()[1]!) && s.scripts()[1]!.includes(Buffer.from('The brief').toString('base64')));
});

test('a late brief still ships its uploads before the agent starts', async () => {
  const dir = path.join(config.dataDir, 'uploads', 'wLate');
  fs.mkdirSync(dir, { recursive: true });
  const file = path.join(dir, 'abcdef0123456789.png');
  fs.writeFileSync(file, 'png');
  const s = pending();
  const started = s.boxes.start(input(s.brief));
  await settle();
  s.write(`see ${file}`);
  await started;
  const at = (needle: string) => s.scripts().findIndex((x) => x.includes(needle));
  assert.ok(at('SHEPHRD_UPLOAD_EOF') >= 0 && at('SHEPHRD_UPLOAD_EOF') < s.scripts().findIndex(starts));
  assert.ok(s.scripts().find(starts)!.includes(Buffer.from('see /data/tmp/shephrd-uploads/wLate/abcdef0123456789.png').toString('base64')));
});

test('any branch that fails deletes the box, once, and starts no agent', async () => {
  // The brief fails while the box is being made, and after it was prepared.
  for (const when of ['creating', 'prepared'] as const) {
    const s = pending();
    const started = s.boxes.start(input(s.brief));
    const refused = assert.rejects(started, /no brief/);
    if (when === 'prepared') await settle();
    s.fail(new Error('no brief'));
    await refused;
    assert.equal(s.p.boxes.size, 0, when);
    assert.equal(s.p.calls.filter((c) => c.op === 'remove').length, 1);
    assert.ok(!s.scripts().some(starts));
  }
  // The setup fails while the brief is still being written: the start fails now, not when the brief arrives.
  const setup = pending((p) => p.handlers.push({ match: 'ensure_tmux', reply: () => ({ code: 5, stdout: '', stderr: 'no GitHub' }) }));
  await assert.rejects(setup.boxes.start(input(setup.brief)), (e: Error) => e instanceof CloudError && /exit 5\): no GitHub/.test(e.message));
  assert.equal(setup.p.boxes.size, 0);
  setup.write('late');
  await settle();
  assert.ok(!setup.scripts().some(starts));
  // The launch fails.
  const launch = pending((p) => p.handlers.push({ match: 'tmux new-session', reply: () => ({ code: 1, stdout: '', stderr: 'tmux: no' }) }));
  const started = launch.boxes.start(input(launch.brief));
  const refused = assert.rejects(started, /tmux: no/);
  await settle();
  launch.write('b');
  await refused;
  assert.equal(launch.p.boxes.size, 0);
  // Refused by the cap: nothing was made, and a brief that fails afterwards is nobody's unhandled rejection.
  const cap = pending();
  await cap.boxes.start({ ...input('b'), sessionId: 'r_0' });
  await assert.rejects(cap.boxes.start(input(cap.brief)), (e: Error) => e instanceof CloudError && e.status === 429);
  cap.fail(new Error('too late'));
  await settle();
  assert.equal(cap.p.calls.filter((c) => c.op === 'create').length, 1);
});
