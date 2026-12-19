import assert from 'node:assert/strict';
import { after, describe, it } from 'node:test';
import { execFileSync, spawn, spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { DEPS_HOOK_TIMEOUT_S, DEPS_INSTALL_S, DEPS_WAIT_S, launchScript, parseStages, prepareScript, preworkScript } from './prework.ts';

/**
 * The setup scripts run for real by bash, in a pretend box: `/data` and `$HOME` are temp folders, GitHub is a local repo, and
 * `npm`, `claude`, `tmux`, `gh` and `nomac` are fakes that log what they were called with. The fake `npm ci` holds until the
 * test says so (`release`), so "the agent starts while npm is still installing" is an order of events, not a race.
 */
const roots: string[] = [];
after(() => roots.forEach((r) => fs.rmSync(r, { recursive: true, force: true })));
const has = (c: string) => spawnSync('bash', ['-c', `command -v ${c}`]).status === 0;
const skip = !has('flock') || !has('setsid') ? 'needs flock and setsid (Linux, as in a box)' : false;

const INPUT = { repo: 'acme/app', branch: 'feat/thing-1a2b', base: 'main', skills: [] };
const BRIEF = "Do it.\n  Keep 'this'   exactly $(no) `no`\n";

function box(opts: { lock?: boolean; cloned?: boolean; without?: string[] } = {}) {
  const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'box-')));
  roots.push(root);
  const p = (...x: string[]) => path.join(root, ...x);
  for (const d of ['home', 'bin', 'gh/acme']) fs.mkdirSync(p(d), { recursive: true });
  const git = (cwd: string, ...a: string[]) => execFileSync('git', ['-C', cwd, '-c', 'user.name=t', '-c', 'user.email=t@t', ...a], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] });
  fs.mkdirSync(p('src'));
  git(p('src'), 'init', '-q', '-b', 'main');
  fs.writeFileSync(p('src/package.json'), '{}');
  if (opts.lock !== false) fs.writeFileSync(p('src/package-lock.json'), '{}');
  // The repo carries the plugin, as Shephrd's own does, so the refresh needs no second clone.
  fs.mkdirSync(p('src/plugins/claude-code/.claude-plugin'), { recursive: true });
  fs.mkdirSync(p('src/.claude-plugin'));
  fs.writeFileSync(p('src/plugins/claude-code/.claude-plugin/plugin.json'), '{}');
  fs.writeFileSync(p('src/.claude-plugin/marketplace.json'), '{}');
  git(p('src'), 'add', '-A');
  git(p('src'), 'commit', '-qm', 'init');
  execFileSync('git', ['clone', '-q', '--bare', p('src'), p('gh/acme/app.git')]);
  if (opts.cloned !== false) execFileSync('git', ['clone', '-q', p('gh/acme/app.git'), p('data/work/app')]);
  const fake = (name: string, body: string) => fs.writeFileSync(p('bin', name), `#!/bin/bash\necho "${name} $*" >> '${p('calls.log')}'\n${body}\n`, { mode: 0o755 });
  fake('gh', 'exit 0');
  fake('claude', 'exit 0');
  fake('nomac', '# nomac_started\nexit 0');
  fake('tmux', `[ "$1" = has-session ] && exit 1\n[ "$1" = new-session ] && { env > '${p('tmux.env')}'; cp "$HOME/.shephrd/brief.md" '${p('brief.seen')}'; cp "$HOME/.shephrd/deps-status" '${p('deps.at-launch')}'; }\nexit 0`);
  fake('npm', `mkdir -p node_modules; echo half > node_modules/state\nwhile [ ! -f '${p('release')}' ]; do [ -d '${root}' ] || exit 1; sleep 0.02; done\nrc=$(cat '${p('release')}'); [ "$rc" = 0 ] && echo whole > node_modules/state || echo 'npm error ENOSPC'\nexit "$rc"`);
  let PATH = `${p('bin')}:${process.env.PATH}`;
  if (opts.without) {
    // A PATH with everything but the named tools.
    fs.mkdirSync(p('sys'));
    for (const d of ['/usr/bin', '/bin', path.dirname(process.execPath)]) for (const f of fs.readdirSync(d)) if (!opts.without.includes(f)) try { fs.symlinkSync(path.join(d, f), p('sys', f)); } catch {}
    PATH = `${p('bin')}:${p('sys')}`;
  }
  const env: NodeJS.ProcessEnv = { PATH, HOME: p('home'), GIT_CONFIG_COUNT: '1', GIT_CONFIG_KEY_0: `url.file://${p('gh')}/.insteadOf`, GIT_CONFIG_VALUE_0: 'https://github.com/' };
  const inBox = (script: string) => script.replaceAll('/data/', `${root}/data/`);
  return {
    p,
    release: (code = 0) => {
      fs.writeFileSync(p('release.tmp'), String(code));
      fs.renameSync(p('release.tmp'), p('release'));
    },
    run: (script: string) => spawnSync('bash', ['-s'], { input: inBox(script), env, encoding: 'utf8', timeout: 30_000 }),
    read: (f: string) => fs.readFileSync(p(f), 'utf8').trim(),
    calls: () => fs.readFileSync(p('calls.log'), 'utf8'),
    wait: (secs = 20) => spawnSync('bash', [p('home/.shephrd/deps-wait'), String(secs)], { env, encoding: 'utf8' }),
    /** The agent runs `command`: Claude Code calls the hook registered in settings.json first. */
    gate: (command: string) => {
      const s = JSON.parse(fs.readFileSync(p('home/.claude/settings.json'), 'utf8')) as { hooks: { PreToolUse: { matcher: string; hooks: { command: string; timeout: number }[] }[] } };
      const hook = s.hooks.PreToolUse.find((x) => new RegExp(`^(${x.matcher})$`).test('Bash'))!.hooks[0]!;
      const child = spawn('bash', ['-c', hook.command], { env, stdio: ['pipe', 'ignore', 'pipe'] });
      let err = '';
      child.stderr!.on('data', (d) => (err += d));
      child.stdin!.end(JSON.stringify({ tool_name: 'Bash', tool_input: { command } }));
      const state = { done: false };
      const exit = new Promise<{ code: number | null; err: string }>((r) => child.on('close', (code) => ((state.done = true), r({ code, err }))));
      return { state, exit, timeout: hook.timeout };
    },
  };
}

describe('prework run in a pretend box', { skip }, () => {
  it('the agent starts while npm ci still runs; its shell waits only where the install matters', async () => {
    const b = box();
    const r = b.run(preworkScript({ ...INPUT, brief: BRIEF }));
    assert.equal(r.status, 0, r.stderr);
    assert.match(r.stdout, /SHEPHRD_PREWORK_OK/);
    assert.equal(fs.readFileSync(b.p('brief.seen'), 'utf8'), BRIEF, 'the brief reaches the agent byte for byte');
    assert.equal(b.read('deps.at-launch'), 'installing', 'claude was started with the install still running');
    assert.deepEqual(parseStages(r.stdout).map((s) => s.name), ['box.tools', 'box.git', 'box.deps', 'box.plugin-skills', 'box.settings']);

    // Reading goes straight through.
    for (const c of ['git status && git log --oneline | head -5', 'rg -n "foo" src | wc -l', 'cat package.json 2>&1']) assert.equal((await b.gate(c).exit).code, 0, c);
    // Anything that could meet the half-installed tree waits for it, and then sees a whole one.
    const held = ['npm test', 'cd server && node --test', 'ls node_modules', 'git commit -m x', 'echo $(npx tsc)', 'find . -exec node {} ;', 'FOO=1 make'].map((c) => b.gate(c));
    assert.ok(held[0]!.timeout > 540, 'the hook outlives its own wait, so a timeout never lets a command through');
    await new Promise((res) => setTimeout(res, 400));
    assert.ok(held.every((h) => !h.state.done), 'held while npm ci runs');
    assert.equal(b.wait(0).status, 75, 'deps-wait says: still running');
    assert.equal(b.read('data/work/app/node_modules/state'), 'half');
    b.release();
    assert.deepEqual((await Promise.all(held.map((h) => h.exit))).map((x) => x.code), held.map(() => 0));
    assert.equal(b.read('data/work/app/node_modules/state'), 'whole');
    assert.equal(b.wait().status, 0);
    assert.equal(b.calls().match(/^npm ci/gm)!.length, 1);
  });

  it('a failed install is told to the agent once, with the log, and never blocks the repair', async () => {
    const b = box();
    b.release(1);
    assert.equal(b.run(preworkScript({ ...INPUT, brief: BRIEF })).status, 0, 'as before, a failed npm ci does not fail the start');
    const told = await b.gate('npm test').exit;
    assert.equal(told.code, 2);
    assert.match(told.err, /did not finish[\s\S]*ENOSPC[\s\S]*npm ci/);
    assert.equal((await b.gate('npm test').exit).code, 0, 'said once');
    const c = box();
    c.release(1);
    c.run(preworkScript({ ...INPUT, brief: BRIEF }));
    assert.equal((await c.gate('npm ci').exit).code, 0);
  });

  it('an installer that dies is a failed install, not an endless wait', async () => {
    const b = box();
    assert.equal(b.run(preworkScript({ ...INPUT, brief: BRIEF })).status, 0);
    // Its own processes only: the ones whose folder is this test's checkout.
    const pids = fs.readdirSync('/proc').filter((d) => /^\d+$/.test(d)).filter((d) => { try { return fs.readlinkSync(`/proc/${d}/cwd`) === b.p('data/work/app'); } catch { return false; } });
    assert.ok(pids.length);
    for (const pid of pids) try { process.kill(Number(pid), 'SIGKILL'); } catch {}
    assert.equal(b.read('home/.shephrd/deps-status'), 'installing');
    assert.equal(b.wait().status, 1);
    assert.equal((await b.gate('npm test').exit).code, 2);
  });

  it('an install that never ends is stopped, told once, and gives the agent its shell back', async () => {
    const b = box();
    // The limit, in a test's time.
    const script = preworkScript({ ...INPUT, brief: BRIEF }).replace(/timeout -k \d+ \d+ /, 'timeout -k 1 1 ');
    assert.equal(b.run(script).status, 0);
    assert.equal(b.wait(15).status, 1, 'not "still running" for ever');
    const told = await b.gate('npm test').exit;
    assert.equal(told.code, 2);
    assert.match(told.err, /did not finish/);
    assert.equal((await b.gate('ps aux').exit).code, 0, 'the shell is free again');
    assert.ok(DEPS_INSTALL_S + 10 < DEPS_WAIT_S && DEPS_WAIT_S < DEPS_HOOK_TIMEOUT_S, 'one wait always sees the end of the install');
  });

  it('prepare + launch leave the same box as the single script: same calls, same env for tmux', () => {
    const norm = (b: ReturnType<typeof box>, s: string) => s.replaceAll(b.p(), 'ROOT').split('\n').filter((l) => !/^(_|SHLVL|PWD|OLDPWD)=/.test(l)).sort().join('\n');
    const one = box();
    const two = box();
    for (const b of [one, two]) b.release();
    assert.equal(one.run(preworkScript({ ...INPUT, brief: BRIEF })).status, 0);
    const prep = two.run(prepareScript(INPUT));
    assert.equal(prep.status, 0, prep.stderr);
    assert.ok(!fs.existsSync(two.p('tmux.env')), 'no agent before its brief');
    assert.equal(two.run(launchScript(INPUT.repo, BRIEF)).status, 0);
    assert.equal(norm(two, two.read('tmux.env')), norm(one, one.read('tmux.env')));
    assert.equal(norm(two, two.calls()), norm(one, one.calls()));
    assert.equal(two.read('brief.seen'), one.read('brief.seen'));
    for (const b of [one, two]) assert.equal(spawnSync('git', ['-C', b.p('data/work/app'), 'branch', '--show-current'], { encoding: 'utf8' }).stdout.trim(), INPUT.branch);
  });

  it('no snapshot clone: the probe runs and the repo is cloned; no lock file: nothing to wait for', async () => {
    const b = box({ cloned: false, lock: false });
    const r = b.run(preworkScript({ ...INPUT, brief: BRIEF }));
    assert.equal(r.status, 0, r.stderr);
    assert.ok(fs.existsSync(b.p('data/work/app/.git')));
    assert.equal(b.read('home/.shephrd/deps-status'), 'none');
    assert.equal((await b.gate('npm test').exit).code, 0);
    assert.doesNotMatch(b.calls(), /^npm ci/m);
  });

  it('without flock, or when asked, npm ci runs in the foreground as before', () => {
    for (const b of [box({ without: ['flock'] }), box()]) {
      b.release();
      const r = b.run(preworkScript({ ...INPUT, brief: BRIEF, backgroundDeps: fs.existsSync(b.p('sys')) }));
      assert.equal(r.status, 0, r.stderr);
      assert.equal(b.read('deps.at-launch'), 'ok', 'installed before the agent started');
    }
  });

  it('relay: settings.json denies the spawn tools and the registered hook refuses them with the relay text', () => {
    const b = box();
    b.release();
    const r = b.run(preworkScript({ ...INPUT, brief: BRIEF }));
    assert.equal(r.status, 0, r.stderr);
    const s = JSON.parse(fs.readFileSync(b.p('home/.claude/settings.json'), 'utf8')) as { permissions: { deny: string[] }; hooks: { PreToolUse: { matcher: string; hooks: { command: string }[] }[] } };
    for (const t of ['Agent', 'Task', 'Workflow', 'Skill(fleet-dispatch)', 'Skill(fleet-review)']) assert.ok(s.permissions.deny.includes(t), t);
    const entry = s.hooks.PreToolUse.find((x) => x.hooks[0]!.command.includes('relay-guard'))!;
    for (const tool of ['Agent', 'Task', 'Workflow', 'Skill', 'Bash']) assert.match(entry.matcher, new RegExp(`\\b${tool}\\b`));
    const run = (tool_name: string, tool_input: object) => spawnSync('bash', ['-c', entry.hooks[0]!.command], { input: JSON.stringify({ tool_name, tool_input }), encoding: 'utf8' }).stdout;
    assert.match(run('Agent', { prompt: 'x' }), /Cloud Sessions don't start other agents[\s\S]*report_to_workspace/);
    assert.equal(run('Bash', { command: 'npm test' }), '');
    // The deps gate is still registered, first.
    assert.match(s.hooks.PreToolUse[0]!.hooks[0]!.command, /deps-gate/);
  });
});
