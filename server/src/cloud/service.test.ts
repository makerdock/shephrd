import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import fs from 'node:fs';
import path from 'node:path';
import { PassThrough } from 'node:stream';
import { beforeEach, test } from 'node:test';
import { config } from '../config.ts';
import { readCaps } from './caps.ts';
import { chooseRunner } from './default-runner.ts';
import { type CliResult, CliMissingError, VERIFIED_CLI, locateCli, boxState, execResult, toBox, bundledCli, checkCli, checkedCli, findCli, linuxCost, type spawnCli } from './instabox.ts';
import { readSettings } from './lifecycle.ts';
import { readInstaboxPrefs, writeInstaboxPrefs } from './prefs.ts';
import { Instabox, parseLogin, planOf } from './service.ts';

const PAT = `github_pat_${'a'.repeat(40)}`;
const CLAUDE = `sk-ant-oat01-${'b'.repeat(40)}`;
const prefsFile = path.join(config.dataDir, 'instabox.json');
beforeEach(() => fs.rmSync(prefsFile, { force: true }));

const ok = (v: unknown): CliResult => ({ code: 0, stdout: JSON.stringify(v), stderr: '' });
const SIGNED_OUT: CliResult = { code: 3, stdout: '{"error":{"code":"not_logged_in","message":"not logged in"}}', stderr: '' };
const SECRETS = [
  { name: 'GH_TOKEN', hosts: ['api.github.com', 'github.com'] },
  { name: 'CLAUDE_CODE_OAUTH_TOKEN', hosts: ['api.anthropic.com'] },
];

/** A fake CLI: the argv and stdin of every call, and an answer per subcommand. */
function cli(answers: { whoami?: CliResult; secrets?: typeof SECRETS; set?: CliResult; fetch?: typeof fetch } = {}) {
  const calls: { args: string[]; stdin?: string }[] = [];
  const secrets = [...(answers.secrets ?? SECRETS)];
  const svc = new Instabox({
    run: async (args, opts) => {
      calls.push({ args, stdin: opts?.stdin });
      if (args[0] === 'whoami') return answers.whoami ?? ok({ login: 'me@example.com', allowedSpecs: [{ vcpus: 2, memMiB: 4096 }], org: { tier: 'pro' } });
      if (args[0] === 'ls') return ok([{ id: 'm_1', name: 'a', state: 'running' }, { id: 'm_2', name: 'b', state: 'deleted' }]);
      if (args[1] === 'ls') return ok({ items: secrets });
      if (args[1] === 'set') return answers.set ?? ok({});
      throw new Error(`unexpected ${args.join(' ')}`);
    },
    fetch: answers.fetch ?? (async () => new Response('{}')),
  });
  return { svc, calls };
}

test('status: signed in with both Secrets is ready; a missing one, or one on the wrong host, is not', async () => {
  const s = await cli().svc.status();
  assert.deepEqual([s.cli, s.account, s.ready, s.enabled, s.boxes, s.error], ['ok', { login: 'me@example.com', plan: 'pro' }, true, false, 1, null]);
  assert.equal((await cli({ secrets: SECRETS.slice(0, 1) }).svc.status()).ready, false);
  const wrong = await cli({ secrets: [{ name: 'GH_TOKEN', hosts: ['api.github.com'] }, SECRETS[1]!] }).svc.status();
  assert.deepEqual([wrong.github.set, wrong.claude.set, wrong.ready], [false, true, false]);
});

test('status: signed out is a state, an outage an error, a missing CLI its own answer', async () => {
  const out = await cli({ whoami: SIGNED_OUT }).svc.status();
  assert.deepEqual([out.account, out.ready, out.error], [null, false, null]);
  assert.match((await cli({ whoami: { code: 75, stdout: '', stderr: 'no route' } }).svc.status()).error!, /exit 75.*no route/);
  const gone = new Instabox({ run: () => Promise.reject(new CliMissingError()) });
  assert.deepEqual([(await gone.status()).cli, (await gone.status()).error], ['missing', null]);
});

test('GitHub PAT: checked, piped on stdin only, hosts scoped, and the repos it cannot see are named', async () => {
  const seen: string[] = [];
  const { svc, calls } = cli({
    fetch: (async (url: string | URL | Request) => {
      seen.push(String(url));
      return new Response('{}', { status: String(url).endsWith('/o/private') ? 404 : 200 });
    }) as typeof fetch,
  });
  const out = await svc.setGithub(` ${PAT}\n`, ['o/ok', 'o/private', 'o/ok']);
  assert.deepEqual(out.unreachable, ['o/private']);
  assert.equal(seen.length, 4); // the user, the orgs, two distinct repos
  const set = calls.find((c) => c.args[1] === 'set')!;
  assert.deepEqual(set.args, ['secrets', 'set', 'GH_TOKEN', '--host', 'github.com', '--host', 'api.github.com', '--json']);
  assert.equal(set.stdin, PAT);
  assert.ok(!calls.some((c) => c.args.join(' ').includes(PAT)), 'never in argv');
  assert.ok(!JSON.stringify(out).includes(PAT), 'never in the answer');
  assert.ok(!fs.existsSync(prefsFile) || !fs.readFileSync(prefsFile, 'utf8').includes(PAT), 'never on disk');
});

test('GitHub PAT: a malformed, refused or unchecked one is never saved', async () => {
  for (const [token, status, want] of [['hello', 200, 400], [PAT, 401, 400], [PAT, 503, 502]] as const) {
    const { svc, calls } = cli({ fetch: async () => new Response('{}', { status }) });
    await assert.rejects(svc.setGithub(token, []), (e: Error & { status?: number }) => e.status === want && !e.message.includes(PAT));
    assert.ok(!calls.some((c) => c.args[1] === 'set'));
  }
});

test('gh sign-in: saved like a PAT with the owners it reaches; signed out is a clear 409 that quotes nothing', async () => {
  const { svc, calls } = cli({ fetch: (async (u: string) => new Response(u.includes('/user/orgs') ? '[{"login":"acme"},{"login":"beta"}]' : '{"login":"me"}')) as unknown as typeof fetch });
  const token = `gho_${'d'.repeat(36)}`;
  Object.assign((svc as unknown as { deps: object }).deps, { ghToken: async () => token });
  const out = await svc.setGithubFromCli([]);
  assert.deepEqual(out.owners, ['me', 'acme', 'beta']);
  assert.equal(calls.find((c) => c.args[1] === 'set')!.stdin, token);
  assert.ok(!JSON.stringify(out).includes(token));
  Object.assign((svc as unknown as { deps: object }).deps, { ghToken: () => Promise.reject(new Error(`boom ${token}`)) });
  await assert.rejects(svc.setGithubFromCli([]), (e: Error & { status?: number }) => e.status === 409 && !e.message.includes(token) && !e.message.includes('boom'));
});

test('Claude token: setup-token shape only (an API key is refused); a CLI failure carries no token', async () => {
  const { svc, calls } = cli();
  await svc.setClaude(CLAUDE);
  assert.deepEqual(calls.find((c) => c.args[1] === 'set')!.args.slice(2, 5), ['CLAUDE_CODE_OAUTH_TOKEN', '--host', 'api.anthropic.com']);
  await assert.rejects(svc.setClaude(`sk-ant-api03-${'c'.repeat(40)}`), /setup-token/);
  const bad = cli({ set: { code: 1, stdout: '', stderr: `nope ${CLAUDE}` } });
  await assert.rejects(bad.svc.setClaude(CLAUDE), (e: Error) => /didn't save/.test(e.message) && !e.message.includes(CLAUDE));
});

test('the switch: needs ready to go on, always goes off, and the caps are checked', async () => {
  await assert.rejects(cli({ secrets: [] }).svc.setSettings({ enabled: true }), (e: Error & { status?: number }) => e.status === 409);
  assert.equal(readInstaboxPrefs().enabled, false);
  const on = await cli().svc.setSettings({ enabled: true, maxBoxes: 8, dailyUsd: 12.5 });
  assert.deepEqual([on.enabled, on.maxBoxes, on.dailyUsd], [true, 8, 12.5]);
  assert.equal(fs.statSync(prefsFile).mode & 0o777, 0o600);
  assert.equal((await cli({ whoami: SIGNED_OUT }).svc.setSettings({ enabled: false })).enabled, false);
  for (const bad of [{ maxBoxes: 0 }, { maxBoxes: 1.5 }, { maxBoxes: 51 }, { dailyUsd: -1 }, { dailyUsd: 9999 }, { enabled: 'yes' as never }]) {
    await assert.rejects(cli().svc.setSettings(bad), (e: Error & { status?: number }) => e.status === 400);
  }
  assert.equal(readInstaboxPrefs().maxBoxes, 8, 'a refused write changes nothing');
});

test('prefs: a torn or junk file is off; saved caps win over the env', () => {
  fs.mkdirSync(config.dataDir, { recursive: true });
  for (const junk of ['{', 'null', '{"enabled":"true","maxBoxes":-1,"plan":{"vcpus":"x"}}']) {
    fs.writeFileSync(prefsFile, junk);
    assert.deepEqual(readInstaboxPrefs(), { enabled: false, maxBoxes: null, dailyUsd: null, plan: null });
  }
  assert.deepEqual(readCaps({ SHEPHRD_CLOUD_MAX: '2' }, { maxBoxes: 9 }), { maxBoxes: 9, dailyUsd: 5 });
  writeInstaboxPrefs({ maxBoxes: 3 });
  writeInstaboxPrefs({ enabled: true });
  assert.equal(readInstaboxPrefs().maxBoxes, 3);
});

test('plan: a paid plan keeps the small box; a free one gets its only size and the fixed 30 min pause', () => {
  assert.equal(planOf({ allowedSpecs: [{ vcpus: 4, memMiB: 8192 }, { vcpus: 2, memMiB: 4096 }], org: { tier: 'pro' } }), null);
  const free = planOf({ allowedSpecs: [{ vcpus: 4, memMiB: 8192 }], org: { tier: 'free' } });
  assert.deepEqual(free, { vcpus: 4, memMib: 8192, autoSuspendMin: 30 });
  const s = readSettings({}, free);
  assert.deepEqual([s.vcpus, s.memMib, s.autoSuspendMin], [4, 8192, 30]);
  assert.equal(readSettings({ SHEPHRD_CLOUD_VCPUS: '8' }, free).vcpus, 8);
});

test('spend: leased Macs do not count against the cap', () => {
  assert.equal(linuxCost({ costUSD: 81.63, macosUSD: 81.5 })!.toFixed(2), '0.13');
  assert.equal(linuxCost({ costUSD: 2 }), 2);
  assert.equal(linuxCost({}), null);
});

test('default runner: a box when on and possible; an explicit choice wins; otherwise local, with the reason', () => {
  const on = { enabled: true, repo: 'o/r', committed: true };
  const pick = (f: Parameters<typeof chooseRunner>[0]) => {
    const c = chooseRunner(f);
    return `${c.runner}/${c.chosenBy}`;
  };
  assert.equal(pick(on), 'cloud/global-default');
  assert.equal(pick({ ...on, harness: 'claude' }), 'cloud/global-default');
  assert.equal(pick({ ...on, runner: 'local', localReason: 'user-asked' }), 'local/workspace-agent');
  assert.equal(pick({ ...on, runner: 'local' }), 'cloud/global-default');
  assert.equal(pick({ ...on, enabled: false }), 'local/global-default');
  assert.equal(chooseRunner({ ...on, enabled: false }).reason, 'Instabox unavailable (turned off in Settings)');
  assert.equal(pick({ ...on, enabled: false, runner: 'cloud' }), 'cloud/workspace-agent');
  assert.match(chooseRunner({ ...on, harness: 'codex' }).note!, /codex/);
  assert.match(chooseRunner({ ...on, repo: null }).note!, /GitHub origin/);
  assert.match(chooseRunner({ ...on, committed: false }).note!, /no commits/);
});

test('default runner: agent → Workspace pin → auto, and the server fallbacks keep their own reason', () => {
  const on = { enabled: true, repo: 'o/r', committed: true };
  const reason = 'needs this machine: uses the Simulator';
  // The agent's explicit runner and reason beat any pin.
  const asked = chooseRunner({ ...on, pin: 'cloud', runner: 'local', localReason: 'local-only-secret', reason });
  assert.deepEqual([asked.runner, asked.chosenBy, asked.code, asked.note], ['local', 'workspace-agent', 'local-only-secret', null]);
  assert.ok(asked.reason.endsWith(reason));
  assert.equal(chooseRunner({ ...on, pin: 'local', runner: 'cloud', reason: 'no local state' }).runner, 'cloud');
  // A pin beats auto, in both directions, even with Instabox on/off.
  const local = chooseRunner({ ...on, pin: 'local' });
  assert.deepEqual([local.runner, local.chosenBy, local.note], ['local', 'workspace-default', null]);
  assert.match(local.reason, /this machine/);
  const cloud = chooseRunner({ ...on, pin: 'cloud' });
  assert.deepEqual([cloud.runner, cloud.chosenBy], ['cloud', 'workspace-default']);
  // A cloud pin still falls back where a box can't work, saying why.
  for (const [facts, why] of [
    [{ ...on, pin: 'cloud' as const, repo: null }, /GitHub origin/],
    [{ ...on, pin: 'cloud' as const, committed: false }, /no commits/],
    [{ ...on, pin: 'cloud' as const, harness: 'codex' as const }, /codex/],
    [{ ...on, pin: 'cloud' as const, enabled: false }, /turned off in Settings/],
  ] as const) {
    const c = chooseRunner(facts);
    assert.deepEqual([c.runner, c.chosenBy], ['local', 'server-fallback']);
    assert.match(c.reason, why);
  }
  // Auto fallbacks are the server's.
  assert.equal(chooseRunner({ ...on, pin: 'auto', repo: null }).chosenBy, 'server-fallback');
  assert.equal(chooseRunner({ ...on, pin: 'auto' }).chosenBy, 'global-default');
  // An agent's runner with no reason still records one.
  assert.match(chooseRunner({ ...on, runner: 'cloud' }).reason, /Workspace agent/);
});

// ---- Sign-in -----------------------------------------------------------------------------------------------------

const PROMPT = 'To sign in, open https://auth.instabox.sh/device\nand enter the code: ABCD-1234\nWaiting for you to sign in…\n';

function loginCli(opts: { installed?: boolean; install?: () => Promise<void> } = {}) {
  let signedIn = false;
  let installed = opts.installed ?? true;
  const children: (EventEmitter & { stdout: PassThrough; stderr: PassThrough; kill: () => boolean; killed: boolean })[] = [];
  const svc = new Instabox({
    install: async () => {
      await opts.install?.();
      installed = true;
    },
    run: async (args) => !installed ? Promise.reject(new CliMissingError()) : (args[0] === 'whoami' ? (signedIn ? ok({ login: 'me', org: { tier: 'pro' } }) : SIGNED_OUT) : ok(args[0] === 'ls' ? [] : { items: [] })),
    spawn: (() => {
      const c = Object.assign(new EventEmitter(), { stdout: new PassThrough(), stderr: new PassThrough(), killed: false, kill: () => ((c.killed = true), true) });
      children.push(c);
      return c;
    }) as unknown as typeof spawnCli,
  });
  return { svc, children, signIn: () => (signedIn = true) };
}

test('sign-in: the page and code come back, two clicks share one, and it clears once the user is in', async () => {
  const l = loginCli();
  const both = Promise.all([l.svc.login(), l.svc.login()]);
  await new Promise((r) => setImmediate(r));
  l.children[0]!.stderr.write(PROMPT.slice(0, 60));
  l.children[0]!.stderr.write(PROMPT.slice(60));
  const [a, b] = await both;
  assert.equal(l.children.length, 1);
  assert.deepEqual([a.login, b.login], [{ url: 'https://auth.instabox.sh/device', code: 'ABCD-1234' }, { url: 'https://auth.instabox.sh/device', code: 'ABCD-1234' }]);
  l.signIn();
  l.children[0]!.emit('close', 0);
  const s = await l.svc.status();
  assert.deepEqual([s.login, s.account?.login, s.error], [null, 'me', null]);
});

test('sign-in: cancel kills it quietly; one that ends without signing in says so', async () => {
  const l = loginCli();
  const p = l.svc.login();
  await new Promise((r) => setImmediate(r));
  l.children[0]!.stderr.write(PROMPT);
  await p;
  l.svc.cancelLogin();
  l.children[0]!.emit('close', 1);
  assert.equal(l.children[0]!.killed, true);
  assert.deepEqual([(await l.svc.status()).login, (await l.svc.status()).error], [null, null]);
  const again = l.svc.login();
  await new Promise((r) => setImmediate(r));
  l.children[1]!.emit('close', 1);
  assert.match((await again).error!, /did not finish/);
});

const tick = () => new Promise((r) => setTimeout(r, 5));

test('no CLI: connect installs it once, then starts the sign-in by itself', async () => {
  let release = () => {};
  let installs = 0;
  const l = loginCli({ installed: false, install: () => (installs++, new Promise<void>((r) => (release = r))) });
  const [a, b] = await Promise.all([l.svc.login(), l.svc.login()]);
  assert.deepEqual([a.cli, a.installing, b.installing, installs, l.children.length], ['missing', true, true, 1, 0]);
  release();
  await tick();
  assert.equal((await l.svc.status()).installing, true, 'held until the code is there');
  l.children[0]!.stderr.write(PROMPT);
  await tick();
  const s = await l.svc.status();
  assert.deepEqual([s.cli, s.installing, s.login?.code], ['ok', false, 'ABCD-1234']);
});

test('no CLI: a failed install says so and can be retried; a cancelled one starts no sign-in', async () => {
  let fail = true;
  const l = loginCli({ installed: false, install: async () => { if (fail) throw new Error('npm ERR! network'); } });
  await l.svc.login();
  await tick();
  const s = await l.svc.status();
  assert.deepEqual([s.cli, s.installing], ['missing', false]);
  assert.match(s.error!, /Couldn't install the instabox CLI: npm ERR! network/);
  fail = false;
  await l.svc.login();
  await tick();
  assert.equal(l.children.length, 1);

  let release = () => {};
  const c = loginCli({ installed: false, install: () => new Promise<void>((r) => (release = r)) });
  await c.svc.login();
  c.svc.cancelLogin();
  release();
  await tick();
  assert.deepEqual([c.children.length, (await c.svc.status()).installing], [0, false]);
});

test("findCli: the user's own on PATH first, then Shephrd's; a folder or a non-executable is not one", () => {
  const dir = fs.mkdtempSync(path.join(config.dataDir, 'cli-'));
  const own = path.join(dir, 'instabox');
  const ours = bundledCli(path.join(dir, 'tools'), 'linux', 'x64');
  assert.ok(ours.endsWith('node_modules/instabox/cli/instabox-linux-amd64'));
  assert.equal(findCli(dir, ours), null);
  fs.mkdirSync(path.dirname(ours), { recursive: true });
  fs.writeFileSync(ours, '', { mode: 0o755 });
  assert.equal(findCli(dir, ours), ours);
  fs.writeFileSync(own, '', { mode: 0o644 });
  assert.equal(findCli(dir, ours), ours);
  fs.chmodSync(own, 0o755);
  assert.equal(findCli(dir, ours), own);
  fs.rmSync(dir, { recursive: true });
});

test('parseLogin: only an instabox.sh page counts', () => {
  assert.equal(parseLogin('open https://evil.example/instabox.sh and enter the code: ABCD-1234'), null);
  assert.equal(parseLogin('open https://auth.instabox.sh.evil.example/x code: ABCD-1234'), null);
  assert.equal(parseLogin('open https://auth.instabox.sh/device'), null);
});

/** A fake `npm i -g instabox` layout: <root>/lib/node_modules/instabox/{bin/instabox.mjs,cli/<native>} and a PATH dir. */
function npmLayout() {
  const root = fs.mkdtempSync(path.join(config.dataDir, 'npm-'));
  const pkg = path.join(root, 'lib', 'node_modules', 'instabox');
  const wrapper = path.join(pkg, 'bin', 'instabox.mjs');
  const native = path.join(pkg, 'cli', `instabox-${process.platform}-${process.arch === 'x64' ? 'amd64' : process.arch}`);
  for (const f of [wrapper, native]) {
    fs.mkdirSync(path.dirname(f), { recursive: true });
    fs.writeFileSync(f, '#!/bin/sh\n', { mode: 0o755 });
  }
  const bin = path.join(root, 'bin');
  fs.mkdirSync(bin);
  return { root, pkg, wrapper, native: fs.realpathSync(native), bin, own: path.join(bin, 'instabox') };
}

test('findCli: a PATH copy that is the npm wrapper (or a symlink to it) resolves to the native binary', () => {
  const l = npmLayout();
  const none = path.join(l.root, 'none');
  fs.symlinkSync(l.wrapper, l.own);
  assert.equal(findCli(l.bin, none), l.native, 'symlink to the .mjs');
  fs.rmSync(l.own);
  fs.symlinkSync('../lib/node_modules/instabox/bin/instabox.mjs', l.own);
  assert.equal(findCli(l.bin, none), l.native, 'relative symlink, as npm makes it');
  fs.rmSync(l.own);
  fs.copyFileSync(l.wrapper, path.join(l.pkg, 'bin', 'instabox'));
  assert.equal(findCli(path.join(l.pkg, 'bin'), none), l.native, 'the wrapper named instabox inside bin/');
  fs.symlinkSync(l.native, l.own);
  assert.equal(fs.realpathSync(findCli(l.bin, none)!), l.native, 'a symlink to the native binary runs that binary');
  fs.rmSync(l.native);
  fs.rmSync(l.own);
  fs.symlinkSync(l.wrapper, l.own);
  assert.equal(findCli(l.bin, none), null, 'no native build: the wrapper is skipped, never run');
  fs.rmSync(l.root, { recursive: true });
});

test('findCli: a native binary in a plain bin dir is left alone; SHEPHRD_INSTABOX_BIN wins unresolved', () => {
  const dir = fs.mkdtempSync(path.join(config.dataDir, 'cli-'));
  fs.mkdirSync(path.join(dir, 'bin'));
  const own = path.join(dir, 'bin', 'instabox');
  fs.writeFileSync(own, '', { mode: 0o755 });
  assert.equal(findCli(path.join(dir, 'bin'), path.join(dir, 'x')), own);
  process.env.SHEPHRD_INSTABOX_BIN = '/bin/false';
  try {
    assert.equal(findCli(path.join(dir, 'bin')), '/bin/false');
    assert.equal(checkedCli('/bin/false', () => assert.fail('not probed')), null);
  } finally {
    delete process.env.SHEPHRD_INSTABOX_BIN;
  }
  fs.rmSync(dir, { recursive: true });
});

const FIX = path.join(import.meta.dirname, 'fixtures', 'instabox-0.8.805');
const fixture = (n: string) => fs.readFileSync(path.join(FIX, n), 'utf8');
/** The real 0.8.805 `--version` and `--help` output, as the fake CLI. */
const real0805 = (_bin: string, args: string[]) => {
  if (args[0] === '--version') return fixture('version.txt');
  return fixture(`help-${args.slice(0, -1).join('-')}.txt`);
};

test('checkCli: the real 0.8.805 help passes; the verified version is recorded', () => {
  const r = checkCli('/x/instabox', real0805);
  assert.deepEqual([r.problems, r.warnings, r.version], [[], [], VERIFIED_CLI]);
  assert.equal(JSON.parse(fixture('signed-out.json')).error.code, 'not_logged_in');
});

test('checkCli: a missing flag names the binary and the fix; another version only warns', () => {
  const old = (b: string, a: string[]) => (a[0] === '--version' ? 'instabox 0.8.338+abc\n' : real0805(b, a).replace(/^\s+--env-file\b.*$/m, ''));
  const r = checkCli('/x/instabox', old);
  assert.match(r.problems[0]!, /`create` has no --env-file/);
  assert.match(r.problems.at(-1)!, /native binary .*instabox update/);
  assert.match(r.warnings[0]!, /older than 0\.8\.805/);
  const newer = checkCli('/x/instabox', (b, a) => (a[0] === '--version' ? 'instabox 0.9.1+abc\n' : real0805(b, a)));
  assert.deepEqual([newer.problems.length, newer.warnings.length], [0, 1]);
  const wrapper = checkCli('/x/instabox', () => { throw new Error('node: -: not found'); });
  assert.match(wrapper.problems[0]!, /did not run \(node: -: not found\)/);
});

test('0.8.805 fixtures: ls, secrets ls, usage and exec parse into what Shephrd reads', () => {
  const ls = JSON.parse(fixture('ls.json')) as Parameters<typeof toBox>[0][];
  assert.ok(Array.isArray(ls), 'ls is a top-level array, not {items}');
  const boxes = ls.map(toBox);
  assert.deepEqual(boxes.map((b) => [b.state, b.meta.shephrd, typeof b.createdAt]), [['running', '1', 'number'], ['paused', '1', 'number']]);
  assert.equal(boxState('suspended'), 'paused');

  const items = (JSON.parse(fixture('secrets-ls.json')) as { items: { name: string; hosts: string[] }[] }).items;
  assert.deepEqual([items[0]!.name, items[0]!.hosts], ['GH_TOKEN', ['api.github.com', 'github.com']]);

  // No `costUSD` in 0.8.805: runtime + storage + egress, leased Macs left out ($12 in the fixture).
  const usage = JSON.parse(fixture('usage.json')) as { cost: Parameters<typeof linuxCost>[0] };
  assert.ok(Math.abs(linuxCost(usage.cost)! - 0.8) < 1e-9);
  assert.equal(linuxCost({ costUSD: 13, macosUSD: 12 }), 1, '0.8.338 sent a total');
  assert.equal(linuxCost({}), null);

  const ran = execResult({ code: 0, stdout: fixture('exec.json'), stderr: '' });
  assert.deepEqual([ran.code, ran.stdout, ran.stderr], [0, 'hi\n', '']);
  const failed = execResult({ code: 7, stdout: JSON.stringify({ stdout: '', stderr: 'boom', exitCode: 7, truncated: true }), stderr: '' });
  assert.deepEqual([failed.code, failed.stderr], [7, 'boom']);
});

test('linuxCost: on a real 0.8.805 period (Dec 1-19) runtimeUSD is vCPU + memory, and leased Macs stay out', () => {
  const real = { vcpuUSD: 7.448721630453333, memUSD: 8.379811834260014, runtimeUSD: 15.828533464713347, macosUSD: 0.3275 };
  assert.ok(Math.abs(real.vcpuUSD + real.memUSD - real.runtimeUSD) < 1e-9, 'vcpuUSD and memUSD are inside runtimeUSD: not added again');
  assert.equal(linuxCost(real), real.runtimeUSD, 'no storage or egress given: runtime alone, macosUSD not added');
  assert.ok(Math.abs(linuxCost({ ...real, storageUSD: 1.5, egressUSD: 0.25 })! - (real.runtimeUSD + 1.75)) < 1e-9);
});

test('findCli: a wrapper with no native binary is skipped for the next PATH entry or the installed one', () => {
  const l = npmLayout();
  fs.rmSync(l.native);
  fs.symlinkSync(l.wrapper, l.own);
  const other = fs.mkdtempSync(path.join(config.dataDir, 'cli-'));
  fs.writeFileSync(path.join(other, 'instabox'), '', { mode: 0o755 });
  const sp = [l.bin, other].join(path.delimiter);
  assert.equal(findCli(sp, path.join(l.root, 'none')), path.join(other, 'instabox'), 'a later native entry wins');
  const ours = bundledCli(path.join(l.root, 'tools'));
  fs.mkdirSync(path.dirname(ours), { recursive: true });
  fs.writeFileSync(ours, '', { mode: 0o755 });
  assert.equal(findCli(l.bin, ours), ours, 'else the installed one');
  fs.rmSync(l.root, { recursive: true });
  fs.rmSync(other, { recursive: true });
});

test('findCli: a bare .mjs or node-shebang script on PATH is a wrapper; with nothing native left it is reported, not run', () => {
  const dir = fs.mkdtempSync(path.join(config.dataDir, 'cli-'));
  const own = path.join(dir, 'instabox');
  fs.writeFileSync(own, 'console.log(1)\n', { mode: 0o755 });
  fs.renameSync(own, `${own}.mjs`);
  fs.symlinkSync(`${own}.mjs`, own);
  assert.deepEqual(locateCli(dir, path.join(dir, 'none')), { bin: null, wrapper: own });
  fs.rmSync(own);
  fs.writeFileSync(own, '#!/usr/bin/env node\nconsole.log(1)\n', { mode: 0o755 });
  assert.deepEqual(locateCli(dir, path.join(dir, 'none')), { bin: null, wrapper: own }, 'a node shebang');
  fs.writeFileSync(own, '#!/bin/sh\n', { mode: 0o755 });
  assert.deepEqual(locateCli(dir, path.join(dir, 'none')), { bin: own, wrapper: null }, 'a shell script is not one');
  fs.rmSync(dir, { recursive: true });
});
