import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { PassThrough } from 'node:stream';
import { DatabaseSync } from 'node:sqlite';
import { test } from 'node:test';
import type { HarnessSettings } from '@shephrd/shared';
import { isAllowed, isDeniedForFull } from '../lan/app.ts';
import { redactDeep } from '../redact.ts';
import type { RunResult } from './exec.ts';
import { checksumOf, finishClaudeOnboarding, ghAsset, paronAsset } from './install.ts';
import { Setup, SetupError } from './service.ts';
import { SETUP_TOOLS, type Runner, checkClaude, checkCodex, checkDevin, checkGh, checkNomac, checkOpencode, parseClaude, parseDevice } from './tools.ts';

// What each CLI printed, signed out, with no terminal (gh 2.100, codex 0.172, claude 2.1.333, nomac 0.36).
const GH = '\n! First copy your one-time code: 6479-6142\nOpen this URL to continue in your web browser: https://github.com/login/device\n';
const CODEX = 'Welcome to Codex [v\x1b[90m0.172.0\x1b[0m]\n1. Open this link\n   \x1b[94mhttps://auth.openai.com/codex/device\x1b[0m\n\n2. Enter this one-time code\n   \x1b[94mCBG2-153MH\x1b[0m\n';
const CLAUDE = "Opening browser to sign in…\nIf the browser didn't open, visit:\nhttps://claude.ai/oauth/authorize?code=true&state=abc\nPaste code here if prompted > ";
const NOMAC = '\n  To connect this device, open:\n\n    https://nomac.app/device?code=RGF6-GU5J\n\n  and confirm this code:  RGF6-GU5J\n';

const r = (over: Partial<RunResult> = {}): RunResult => ({ code: 0, stdout: '', stderr: '', timedOut: false, ...over });
const tick = () => new Promise((res) => setTimeout(res, 5));

test('sign-in pages and codes are read from real output, never from half of it or another host', () => {
  assert.deepEqual(parseDevice(GH, ['github.com']), { url: 'https://github.com/login/device', code: '6479-6142', paste: false });
  assert.deepEqual(parseDevice(CODEX, ['auth.openai.com']), { url: 'https://auth.openai.com/codex/device', code: 'CBG2-153MH', paste: false });
  assert.deepEqual(parseDevice(NOMAC, ['nomac.app']), { url: 'https://nomac.app/device?code=RGF6-GU5J', code: 'RGF6-GU5J', paste: false });
  assert.deepEqual(parseClaude(CLAUDE), { url: 'https://claude.ai/oauth/authorize?code=true&state=abc', code: null, paste: true });
  assert.equal(parseDevice(GH.slice(0, -10), ['github.com']), null);
  assert.equal(parseClaude('visit:\nhttps://claude.ai/oauth/auth'), null);
  assert.equal(parseDevice(GH.replace('github.com', 'github.com.evil.example'), ['github.com']), null);
  // The API redacts every body: the page and code must come through it whole.
  for (const l of [parseDevice(GH, ['github.com']), parseDevice(CODEX, ['auth.openai.com']), parseClaude(CLAUDE)]) assert.deepEqual(redactDeep(l), l);
});

test('gh: no token is signed out, a 401 is invalid, anything else it cannot check is unknown', async () => {
  const gh = (token: RunResult, me = r()): Runner => async (_b, a) => (a[0] === 'auth' ? token : me);
  assert.equal((await checkGh('gh', gh(r({ code: 1 })))).signedIn, false);
  assert.deepEqual(await checkGh('gh', gh(r({ stdout: 'x\n' }), r({ stdout: 'octocat\n' }))), { signedIn: true, account: 'octocat' });
  const bad = await checkGh('gh', gh(r({ stdout: 'x' }), r({ code: 1, stderr: 'gh: Bad credentials (HTTP 401)' })));
  assert.equal(bad.signedIn, false);
  assert.match(bad.note!, /expired or was revoked/);
  assert.equal((await checkGh('gh', gh(r({ stdout: 'x' }), r({ code: 1, stderr: 'dial tcp: no such host' })))).signedIn, null);
});

test('harness and NoMac checks', async () => {
  const says = (o: Partial<RunResult>): Runner => async () => r(o);
  assert.deepEqual(await checkClaude('c', says({ stdout: '{"loggedIn":true,"email":"me@example.com"}' })), { signedIn: true, account: 'me@example.com' });
  assert.equal((await checkClaude('c', says({ code: 1, stdout: '{"loggedIn":false}' }))).signedIn, false);
  assert.equal((await checkClaude('c', says({ code: 1, timedOut: true }))).signedIn, null);
  assert.equal((await checkCodex('c', says({ stderr: 'Logged in using ChatGPT' }))).signedIn, true);
  assert.equal((await checkCodex('c', says({ code: 1, stderr: 'Not logged in' }))).signedIn, false);
  assert.equal((await checkCodex('c', says({ stderr: 'Logged in using an API key - sk-…' }))).signedIn, false);
  assert.equal((await checkDevin('c', says({ stdout: 'Logged in (via Devin).\n  Email:   me@example.com\n' }))).account, 'me@example.com');
  assert.equal((await checkDevin('c', says({ stdout: 'Not logged in.' }))).signedIn, false);
  assert.deepEqual(await checkNomac('c', says({ stdout: 'org:         Personal (org_66Kh)\n' })), { signedIn: true, account: 'Personal' });
  assert.equal((await checkNomac('c', says({ code: 1, stdout: 'Not logged in. Run `nomac login`' }))).signedIn, false);
});

/** A Setup over fake tools: which are there, which are signed in, and the sign-in child of the last start. */
function fake(state: { installed: string[]; signedIn: string[]; unknown?: string[]; install?: (id: string) => Promise<void> }) {
  const spawned: { id: string; child: EventEmitter & { stdin: PassThrough; stdout: PassThrough; stderr: PassThrough; kill: () => boolean; killed?: boolean } }[] = [];
  const prefs: { value: HarnessSettings; writes: number } = { value: { orchestrator: 'codex', worker: 'codex' }, writes: 0 };
  const svc = new Setup({
    settings: { read: () => prefs.value, write: (v) => { prefs.value = v; prefs.writes++; } },
    tools: SETUP_TOOLS.map((t) => ({
      ...t,
      check: async () => ({ signedIn: state.unknown?.includes(t.id) ? null : state.signedIn.includes(t.id), account: null }),
      ...(t.install ? { install: async () => { await state.install?.(t.id); state.installed.push(t.id); } } : {}),
      ...(t.login ? { login: { ...t.login, after: undefined } } : {}),
    })),
    find: (id) => (state.installed.includes(id) ? `/fake/${id}` : null),
    run: async () => r({ stdout: 'v1.2.3' }),
    spawn: (bin) => {
      const child = Object.assign(new EventEmitter(), { stdin: new PassThrough(), stdout: new PassThrough(), stderr: new PassThrough(), kill: () => (child.killed = true) }) as (typeof spawned)[0]['child'];
      spawned.push({ id: bin.replace('/fake/', ''), child });
      return child as never;
    },
  });
  const tool = async (id: string) => (await svc.status()).tools.find((t) => t.id === id)!;
  return { svc, spawned, tool, state, prefs };
}

test('ready needs GitHub and any one harness; NoMac never counts, an unknown sign-in does not lock', async () => {
  const ready = async (installed: string[], signedIn: string[]) => (await fake({ installed, signedIn }).svc.status()).ready;
  assert.equal(await ready([], []), false);
  assert.equal(await ready(['gh'], ['gh']), false);
  assert.equal(await ready(['codex'], ['codex']), false);
  assert.equal(await ready(['gh', 'codex'], ['codex']), false);
  assert.equal(await ready(['gh', 'nomac'], ['gh', 'nomac']), false);
  assert.equal(await ready(['gh', 'claude'], ['gh', 'claude']), true);
  assert.equal(await ready(['gh', 'opencode'], ['gh']), false);
  assert.equal((await fake({ installed: ['gh', 'codex'], signedIn: ['gh'], unknown: ['codex'] }).svc.status()).ready, true);
});

test('start: installs, then signs in; two clicks share one job; the finished sign-in shows at once', async () => {
  let installs = 0;
  const f = fake({ installed: [], signedIn: [], install: async () => void installs++ });
  const [a] = await Promise.all([f.svc.start('gh'), f.svc.start('gh')]);
  assert.equal(a.tools[0]!.phase, 'installing');
  await tick();
  assert.equal(installs, 1);
  assert.equal(f.spawned.length, 1);
  f.spawned[0]!.child.stderr.write(GH);
  await tick();
  assert.deepEqual([(await f.tool('gh')).phase, (await f.tool('gh')).login?.code], ['signing-in', '6479-6142']);
  f.state.signedIn.push('gh');
  f.spawned[0]!.child.emit('close', 0);
  await tick();
  const done = await f.tool('gh');
  assert.deepEqual([done.ready, done.phase, done.login, done.error], [true, null, null, null]);
});

test('a new harness becomes primary only where the current one cannot run', async () => {
  const signIn = async (installed: string[], signedIn: string[], id: string) => {
    const f = fake({ installed, signedIn });
    await f.svc.start(id);
    await tick();
    f.state.signedIn.push(id);
    f.spawned[0]!.child.emit('close', 0);
    await tick();
    return f.prefs;
  };
  assert.deepEqual((await signIn(['claude'], [], 'claude')).value, { orchestrator: 'claude', worker: 'claude' });
  assert.equal((await signIn(['claude', 'codex'], ['codex'], 'claude')).writes, 0);
  assert.equal((await signIn(['codex'], [], 'codex')).writes, 0);
  assert.equal((await signIn(['gh'], [], 'gh')).writes, 0);
});

test('a failed install or sign-in is an error on that tool, and can be started again', async () => {
  const f = fake({ installed: [], signedIn: [], install: () => Promise.reject(new Error('no network')) });
  await f.svc.start('codex');
  await tick();
  assert.deepEqual([(await f.tool('codex')).error, (await f.tool('codex')).phase], ['no network', null]);
  const g = fake({ installed: ['codex'], signedIn: [] });
  await g.svc.start('codex');
  await tick();
  g.spawned[0]!.child.emit('close', 1);
  await tick();
  assert.match((await g.tool('codex')).error!, /didn't finish/);
  await g.svc.start('codex');
  await tick();
  assert.equal(g.spawned.length, 2);
  assert.equal((await g.tool('codex')).error, null);
});

test('cancel stops the sign-in, and its late exit changes nothing', async () => {
  const f = fake({ installed: ['gh'], signedIn: [] });
  await f.svc.start('gh');
  await tick();
  await f.svc.cancel('gh');
  assert.equal(f.spawned[0]!.child.killed, true);
  f.spawned[0]!.child.emit('close', 143);
  await tick();
  assert.deepEqual([(await f.tool('gh')).phase, (await f.tool('gh')).error], [null, null]);
});

test("cancel during an install starts no sign-in", async () => {
  let release = () => {};
  const f = fake({ installed: [], signedIn: [], install: () => new Promise((res) => (release = res)) });
  await f.svc.start('gh');
  await tick();
  await f.svc.cancel('gh');
  release();
  await tick();
  assert.equal(f.spawned.length, 0);
});

test('the pasted code reaches the CLI stdin as one line, and only while it waits', async () => {
  const f = fake({ installed: ['claude'], signedIn: [] });
  await assert.rejects(f.svc.code('claude', 'abc'), (e: SetupError) => e.status === 409);
  await f.svc.start('claude');
  await tick();
  f.spawned[0]!.child.stdout.write(CLAUDE);
  await tick();
  for (const bad of ['', 'a b', 'a\nb', 7]) await assert.rejects(f.svc.code('claude', bad), (e: SetupError) => e.status === 400);
  const s = await f.svc.code('claude', ' abc#def ');
  assert.equal(String(f.spawned[0]!.child.stdin.read()), 'abc#def\n');
  assert.ok(!JSON.stringify(s).includes('abc#def'));
});

test('Paron has no sign-in: installing it is the whole job, and the server start installs it only when it is missing', async () => {
  let installs = 0;
  const f = fake({ installed: [], signedIn: ['paron'], install: async () => void installs++ });
  assert.deepEqual([(await f.tool('paron')).ready, (await f.tool('paron')).canStart], [false, true]);
  await f.svc.ensure('paron');
  await tick();
  const done = await f.tool('paron');
  assert.deepEqual([done.ready, done.phase, done.error, installs, f.spawned.length], [true, null, null, 1, 0]);
  await f.svc.ensure('paron');
  await f.svc.start('paron');
  await tick();
  assert.deepEqual([installs, f.spawned.length], [1, 0]);
  // A tool with a sign-in is the user's to start.
  await f.svc.ensure('nomac');
  assert.equal(installs, 1);
  const g = fake({ installed: [], signedIn: [], install: () => Promise.reject(new Error('no network')) });
  await g.svc.ensure('paron');
  await tick();
  assert.equal((await g.tool('paron')).error, 'no network');
});

test('the Paron release for this machine, pinned with its checksum', () => {
  assert.match(paronAsset('linux', 'x64').url, /\/paron-Linux-x86_64\.tar\.xz$/);
  assert.match(paronAsset('darwin', 'arm64').sha256, /^[0-9a-f]{64}$/);
  assert.throws(() => paronAsset('darwin', 'x64'), /no build for darwin x64/);
});

test('unknown tools are 404; detected-only ones cannot be started; a phone cannot reach setup', async () => {
  const f = fake({ installed: [], signedIn: [] });
  await assert.rejects(f.svc.start('rm'), (e: SetupError) => e.status === 404);
  await assert.rejects(f.svc.start('devin'), (e: SetupError) => e.status === 400);
  for (const [m, p] of [['GET', '/api/setup'], ['POST', '/api/setup/gh/start'], ['DELETE', '/api/setup/gh/start'], ['POST', '/api/setup/claude/code']] as const) {
    assert.equal(isAllowed(m, p), false);
    assert.equal(isDeniedForFull(m, p), false);
  }
});

test('opencode: a saved provider counts, an install with none does not', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'shephrd-oc-'));
  const config = path.join(dir, 'opencode.json');
  const check = () => checkOpencode(dir, config).signedIn;
  assert.equal(check(), false);
  fs.writeFileSync(config, '{"provider":{"local":{}}}');
  assert.equal(check(), null);
  fs.rmSync(config);
  const db = new DatabaseSync(path.join(dir, 'opencode.db'));
  db.exec('CREATE TABLE credential (id TEXT)');
  assert.equal(check(), false);
  db.exec("INSERT INTO credential VALUES ('a')");
  db.close();
  assert.equal(check(), true);
  fs.writeFileSync(path.join(dir, 'auth.json'), '{"openai":{}}');
  fs.rmSync(path.join(dir, 'opencode.db'));
  assert.equal(check(), true);
});

test('the gh release asset and its checksum', () => {
  assert.equal(ghAsset('2.106.0', 'linux', 'x64'), 'gh_2.106.0_linux_amd64.tar.gz');
  assert.equal(ghAsset('2.106.0', 'darwin', 'arm64'), 'gh_2.106.0_macOS_arm64.zip');
  assert.throws(() => ghAsset('2.106.0', 'win32', 'x64'));
  const sum = 'a'.repeat(64);
  assert.equal(checksumOf(`${'b'.repeat(64)}  other\n${sum}  gh.zip\n`, 'gh.zip'), sum);
  assert.equal(checksumOf('nope  gh.zip', 'gh.zip'), null);
});

test('onboarding keeps every other key and leaves a broken file alone', () => {
  const file = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'shephrd-onb-')), '.claude.json');
  finishClaudeOnboarding(file);
  assert.deepEqual(JSON.parse(fs.readFileSync(file, 'utf8')), { hasCompletedOnboarding: true });
  fs.writeFileSync(file, '{"theme":"dark"}');
  finishClaudeOnboarding(file);
  assert.deepEqual(JSON.parse(fs.readFileSync(file, 'utf8')), { theme: 'dark', hasCompletedOnboarding: true });
  fs.writeFileSync(file, '{oops');
  finishClaudeOnboarding(file);
  assert.equal(fs.readFileSync(file, 'utf8'), '{oops');
});
