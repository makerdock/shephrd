import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import type { RunResult } from '../setup/exec.ts';
import { AutoUpdater } from './auto.ts';
import { DEFAULT_AUTO } from './housekeeping.ts';
import { IdleGate, type IdleSignals } from './idle.ts';
import { Updates } from './service.ts';

const ok: RunResult = { code: 0, stdout: '', stderr: '', timedOut: false };
const sh = (dir: string, ...args: string[]) => execFileSync('git', ['-C', dir, '-c', 'user.name=t', '-c', 'user.email=t@t', ...args], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }).trim();
const until = async (done: () => boolean) => {
  for (let i = 0; i < 400 && !done(); i++) await new Promise((r) => setTimeout(r, 10));
};

function setup(over: { busy?: () => boolean; settings?: Partial<typeof DEFAULT_AUTO> } = {}) {
  const dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'auto-test-')));
  const origin = path.join(dir, 'origin.git'), dev = path.join(dir, 'dev'), root = path.join(dir, 'root');
  execFileSync('git', ['init', '--quiet', '--bare', '-b', 'main', origin]);
  execFileSync('git', ['clone', '--quiet', origin, dev], { stdio: 'ignore' });
  sh(dev, 'checkout', '--quiet', '-B', 'main');
  const commit = (file: string, text: string) => {
    fs.mkdirSync(path.dirname(path.join(dev, file)), { recursive: true });
    fs.writeFileSync(path.join(dev, file), text);
    sh(dev, 'add', '-A');
    sh(dev, 'commit', '--quiet', '-m', file);
    return sh(dev, 'rev-parse', 'HEAD');
  };
  const first = commit('server/a.ts', '1');
  sh(dev, 'push', '--quiet', 'origin', 'main');
  execFileSync('git', ['clone', '--quiet', origin, root]);

  const calls = { restart: 0, herdr: 0, clean: 0, order: [] as string[] };
  const svc = new Updates({ root, dataDir: path.join(dir, 'data'), supervised: () => true, npm: async () => ok, restart: () => void (calls.restart++, calls.order.push('restart')), now: Date.now });
  let busy = false;
  const signals: IdleSignals = {
    fleetKnown: () => true,
    agents: () => [{ name: 'Session', status: busy || over.busy?.() ? 'working' : 'idle' }],
    workspaceAgents: () => [],
    cloudLinks: () => [],
    runsInFlight: () => 0,
    openCalls: () => 0,
    load: () => ({ level: 'ok', queued: 0, manualPause: false }),
  };
  const rows: string[] = [];
  const notices: string[] = [];
  let now = 1_000_000_000_000;
  const auto = new AutoUpdater({
    updates: svc,
    gate: new IdleGate({ signals, now: () => now, quietMs: 0 }),
    settings: () => ({ ...DEFAULT_AUTO, enabled: true, ...over.settings }),
    cleanCtx: () => ({ checkout: root, dataDir: path.join(dir, 'data'), tmpDir: dir, logDir: dir, now, settings: DEFAULT_AUTO }),
    herdr: async () => (calls.herdr++, calls.order.push('herdr'), { ran: true, before: '1', after: '2', detail: 'herdr 1 → 2' }),
    clean: async () => (calls.clean++, calls.order.push('clean'), { cleaned: [{ what: 'x', path: '/x', bytes: 1024 }], kept: [] }),
    audit: (what, outcome, detail) => void rows.push(`${what}:${outcome}:${detail}`),
    log: (l) => void (process.env.DBG && console.log(l)),
    notify: (t) => (notices.push(t), true),
    stateFile: path.join(dir, 'data', 'update', 'auto.json'),
    now: () => now,
  });
  const publish = () => {
    const next = commit('server/a.ts', String(Math.random()));
    sh(dev, 'push', '--quiet', 'origin', 'main');
    return next;
  };
  return { dir, root, svc, auto, calls, rows, notices, first, publish, setBusy: (b: boolean) => (busy = b), advance: (ms: number) => (now += ms) };
}

test('busy: a pending update is left alone, nothing restarts, herdr and the files are untouched', async () => {
  const t = setup();
  t.publish();
  t.setBusy(true);
  await t.auto.tick();
  assert.deepEqual([sh(t.root, 'rev-parse', 'HEAD'), t.calls.restart, t.calls.herdr, t.calls.clean, t.rows], [t.first, 0, 0, 0, []]);
  t.setBusy(false);
  await t.auto.tick();
  await until(() => t.calls.restart === 1);
  assert.notEqual(sh(t.root, 'rev-parse', 'HEAD'), t.first, 'the next idle round updates');
});

test('idle: fast-forwards, runs housekeeping after the move and before the restart, audits, leaves a notice', async () => {
  const t = setup();
  const next = t.publish();
  await t.auto.tick();
  await until(() => t.calls.restart === 1);
  assert.equal(sh(t.root, 'rev-parse', 'HEAD'), next);
  assert.deepEqual(t.calls.order, ['herdr', 'clean', 'restart']);
  assert.deepEqual(t.rows.map((r) => r.split(':')[0]), ['update-start', 'herdr-update', 'cleanup', 'update-done']);
  assert.match(t.rows[2]!, /removed 1 item/);
  await t.auto.deliverNotice();
  assert.match(t.notices[0]!, /updated itself to .* while nothing was running/);
  await t.auto.deliverNotice();
  assert.equal(t.notices.length, 1, 'reported once');
});

test('the server turns busy between the gate and the move: nothing moves', async () => {
  let asked = 0;
  // The gate's first answers (the round's check, then applyServer's pre-check) are quiet; the one before the move is not.
  const busy = () => ++asked > 2;
  const t2 = setup({ busy });
  t2.publish();
  await t2.auto.tick();
  await new Promise((r) => setTimeout(r, 300));
  assert.deepEqual([sh(t2.root, 'rev-parse', 'HEAD'), t2.calls.restart, t2.calls.herdr], [t2.first, 0, 0]);
});

test('nothing pending: housekeeping runs once a day, not every round', async () => {
  const t = setup();
  await t.auto.tick();
  await t.auto.tick();
  assert.deepEqual([t.calls.herdr, t.calls.clean, t.calls.restart], [1, 1, 0]);
  t.advance(25 * 3600_000);
  await t.auto.tick();
  assert.equal(t.calls.herdr, 2);
});

test('switched off: nothing happens at all', async () => {
  const t = setup({ settings: { enabled: false } }); // the shipped default
  t.publish();
  await t.auto.tick();
  assert.deepEqual([sh(t.root, 'rev-parse', 'HEAD'), t.calls.restart, t.calls.herdr, t.rows], [t.first, 0, 0, []]);
});

test('settings can leave herdr or the cleanup out', async () => {
  const t = setup({ settings: { herdr: false, cleanup: false } });
  await t.auto.tick();
  assert.deepEqual([t.calls.herdr, t.calls.clean], [0, 0]);
});
