import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import type { RunResult } from '../setup/exec.ts';
import { isAllowed } from '../lan/app.ts';
import { UpdateError, type UpdateDeps, Updates, isSupervised } from './service.ts';

const ok: RunResult = { code: 0, stdout: '', stderr: '', timedOut: false };
const sh = (dir: string, ...args: string[]) => execFileSync('git', ['-C', dir, '-c', 'user.name=t', '-c', 'user.email=t@t', ...args], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }).trim();
const tick = async (done: () => boolean) => {
  for (let i = 0; i < 400 && !done(); i++) await new Promise((r) => setTimeout(r, 10));
};

/** An `origin`, a clone of it (the server's checkout), and a second clone that pushes to main. */
function repos() {
  const dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'shephrd-upd-')));
  const origin = path.join(dir, 'origin.git'), dev = path.join(dir, 'dev'), root = path.join(dir, 'root');
  execFileSync('git', ['init', '--quiet', '--bare', '-b', 'main', origin]);
  execFileSync('git', ['clone', '--quiet', origin, dev], { stdio: 'ignore' });
  const commit = (file: string, text: string, msg = file) => {
    fs.mkdirSync(path.dirname(path.join(dev, file)), { recursive: true });
    fs.writeFileSync(path.join(dev, file), text);
    sh(dev, 'add', '-A');
    sh(dev, 'commit', '--quiet', '-m', msg);
    return sh(dev, 'rev-parse', 'HEAD');
  };
  sh(dev, 'checkout', '--quiet', '-B', 'main');
  commit('package-lock.json', '1');
  const first = commit('server/a.ts', '1', 'first');
  const push = () => sh(dev, 'push', '--quiet', 'origin', 'main');
  push();
  execFileSync('git', ['clone', '--quiet', origin, root]);
  return { dir, dev, root, commit, push, first };
}

function make(r: ReturnType<typeof repos>, over: Partial<UpdateDeps> = {}) {
  const calls = { npm: 0, restart: 0 };
  const svc = new Updates({
    root: r.root,
    dataDir: path.join(r.dir, 'data'),
    supervised: () => true,
    npm: async () => (calls.npm++, ok),
    restart: () => void calls.restart++,
    ...over,
  });
  return { svc, calls };
}

test('behind main is available with what changed for it; a change outside the server is current', async () => {
  const r = repos();
  const { svc } = make(r);
  assert.equal((await svc.check()).server.state, 'current');
  r.commit('mac/App.swift', '1', 'app only');
  r.push();
  const s = await svc.check();
  assert.deepEqual([s.server.state, s.server.behind], ['current', 0]);
  r.commit('server/a.ts', '2', 'server fix');
  r.push();
  const t = await svc.check();
  assert.deepEqual([t.server.state, t.server.behind, t.server.canApply, t.latest!.subject], ['available', 1, true, 'server fix']);
});

test('updates: fast-forwards, installs only when the lockfile changed, restarts', async () => {
  for (const detached of [false, true]) {
    const r = repos();
    if (detached) sh(r.root, 'checkout', '--quiet', '--detach');
    const { svc, calls } = make(r);
    await svc.check();
    const next = r.commit('server/a.ts', '2');
    r.push();
    await svc.applyServer();
    await tick(() => calls.restart === 1);
    assert.deepEqual([sh(r.root, 'rev-parse', 'HEAD'), calls.npm, calls.restart], [next, 0, 1]);
  }
  const r = repos();
  const { svc, calls } = make(r);
  await svc.check();
  r.commit('package-lock.json', '2');
  r.push();
  await svc.applyServer();
  await tick(() => calls.restart === 1);
  assert.equal(calls.npm, 1);
});

test('a failed install puts the old commit back and does not restart', async () => {
  for (const detached of [false, true]) {
    const r = repos();
    if (detached) sh(r.root, 'checkout', '--quiet', '--detach');
    const { svc, calls } = make(r, { npm: async () => ({ ...ok, code: 1, stderr: 'ERESOLVE' }) });
    await svc.check();
    r.commit('package-lock.json', '2');
    r.push();
    await svc.applyServer();
    let s = await svc.status();
    for (let i = 0; i < 200 && s.running; i++) s = (await new Promise((x) => setTimeout(x, 10)), await svc.status());
    assert.match(s.error!, /undone.*ERESOLVE/);
    assert.deepEqual([sh(r.root, 'rev-parse', 'HEAD'), calls.restart], [r.first, 0]);
  }
});

test('every app is told: the steps as updating, then restarting; a failure takes the notice down', async () => {
  const r = repos();
  const { svc, calls } = make(r);
  const seen: string[] = [];
  svc.onLifecycle = (ev) => void seen.push(`${ev.phase}:${ev.step}`);
  await svc.check();
  r.commit('package-lock.json', '2');
  r.push();
  await svc.applyServer();
  await tick(() => calls.restart === 1);
  assert.deepEqual(seen, ['updating:Checking', 'updating:Downloading', 'updating:Installing dependencies', 'restarting:Restarting']);

  const f = repos();
  const failing = make(f, { npm: async () => ({ ...ok, code: 1, stderr: 'ERESOLVE' }) });
  const said: string[] = [];
  // A listener that throws never stops the update.
  failing.svc.onLifecycle = (ev) => {
    said.push(ev.phase);
    throw new Error('listener');
  };
  await failing.svc.check();
  f.commit('package-lock.json', '2');
  f.push();
  await failing.svc.applyServer();
  let s = await failing.svc.status();
  for (let i = 0; i < 200 && s.running; i++) s = (await new Promise((x) => setTimeout(x, 10)), await failing.svc.status());
  assert.equal(said.at(-1), 'ready');
  assert.equal(failing.calls.restart, 0);
});

test('never over local work: uncommitted changes, another branch, commits of its own, no supervisor', async () => {
  const refused = async (prep: (root: string) => void, over: Partial<UpdateDeps>, why: RegExp) => {
    const r = repos();
    prep(r.root);
    const { svc, calls } = make(r, over);
    r.commit('server/a.ts', '2');
    r.push();
    await assert.rejects(svc.applyServer(), (e: UpdateError) => e.status === 409 && why.test(e.message));
    assert.equal(calls.restart, 0);
  };
  await refused((d) => fs.writeFileSync(path.join(d, 'server/a.ts'), 'mine'), {}, /uncommitted/);
  await refused((d) => sh(d, 'checkout', '--quiet', '-b', 'feat/x'), {}, /on feat\/x/);
  await refused(() => {}, { supervised: () => false }, /launchd or systemd/);
  const own = (d: string) => {
    fs.writeFileSync(path.join(d, 'server/own.ts'), '1');
    sh(d, 'add', '-A');
    sh(d, 'commit', '--quiet', '-m', 'own');
  };
  await refused(own, {}, /nothing to update/);
});

test('a branch build is custom until its changes are in main, squashed or not', async () => {
  const r = repos();
  sh(r.dev, 'checkout', '--quiet', '-b', 'feat/y');
  r.commit('server/b.ts', '1');
  const build = r.commit('mac/b.swift', '1');
  sh(r.dev, 'push', '--quiet', 'origin', 'feat/y');
  sh(r.root, 'fetch', '--quiet', 'origin');
  sh(r.root, 'checkout', '--quiet', '--detach', build);
  const { svc } = make(r);
  sh(r.dev, 'checkout', '--quiet', 'main');
  r.commit('server/c.ts', '1');
  r.push();
  const before = await svc.check();
  assert.deepEqual([before.server.state, before.server.canApply], ['custom', false]);
  sh(r.dev, 'merge', '--quiet', '--squash', 'feat/y');
  sh(r.dev, 'commit', '--quiet', '-m', 'squashed');
  r.push();
  const after = await svc.check();
  assert.deepEqual([after.server.state, after.server.canApply], ['available', true]);
});

test('a checkout pulled by hand only needs the restart', async () => {
  const r = repos();
  const { svc, calls } = make(r);
  await svc.check();
  r.commit('server/a.ts', '2');
  r.push();
  sh(r.root, 'pull', '--quiet', '--ff-only');
  await svc.applyServer();
  await tick(() => calls.restart === 1);
  assert.equal(calls.restart, 1);
});

test('only the supervised process itself counts, and a phone cannot reach updates', () => {
  assert.equal(isSupervised({ XPC_SERVICE_NAME: 'dev.shephrd.server' }, 10, 1, 'darwin'), true);
  assert.equal(isSupervised({ XPC_SERVICE_NAME: 'dev.shephrd.server' }, 10, 9, 'darwin'), false);
  assert.equal(isSupervised({ SYSTEMD_EXEC_PID: '10' }, 10, 5, 'linux'), true);
  assert.equal(isSupervised({ SYSTEMD_EXEC_PID: '9' }, 10, 5, 'linux'), false);
  for (const [m, p] of [['GET', '/api/update'], ['POST', '/api/update/check'], ['POST', '/api/update/server']] as const) assert.equal(isAllowed(m, p), false);
});
