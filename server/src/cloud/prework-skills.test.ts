import assert from 'node:assert/strict';
import { test } from 'node:test';
import { execFileSync, spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { computedHash } from '../skills/hash.ts';
import { SKILL_MD, makeFixture } from '../skills/fixture.test-util.ts';
import { CloudBoxes } from './lifecycle.ts';
import { ensureNomacScript } from './nomac.ts';
import { FakeProvider } from './provider.ts';
import { type BoxSkillSpec, MAX_SKILL_TAR_BYTES, preworkScript, skillsInstallScript } from './prework.ts';

const tmp = () => fs.mkdtempSync(path.join(os.tmpdir(), 'shephrd-t5-'));

/** A reviewed store folder and its tarball, as `skills/cloud-spec.ts` makes them. */
function tarSkill(root: string, name: string, files: Record<string, string>) {
  const dir = path.join(root, `store-${name}`);
  for (const [f, c] of Object.entries(files)) {
    fs.mkdirSync(path.dirname(path.join(dir, f)), { recursive: true });
    fs.writeFileSync(path.join(dir, f), c);
  }
  const hash = computedHash(dir);
  const tarPath = path.join(root, `${name}.tar`);
  execFileSync('tar', ['-cf', tarPath, '-C', dir, '.']);
  return { name, hash, tarPath } as const;
}

/** Runs the script in real bash with a throwaway HOME; GitHub URLs point at the local fixture repos. */
function runIn(home: string, script: string, base?: string) {
  const env: NodeJS.ProcessEnv = { ...process.env, HOME: home };
  if (base) Object.assign(env, { GIT_CONFIG_COUNT: '1', GIT_CONFIG_KEY_0: `url.${base}/.insteadOf`, GIT_CONFIG_VALUE_0: 'https://github.com/' });
  const r = spawnSync('bash', ['-s'], { input: script, env, encoding: 'utf8' });
  return { code: r.status, err: r.stderr };
}
const pinOf = (home: string, root: '.claude' | '.agents', name: string) => {
  try {
    return fs.readFileSync(path.join(home, root, 'skills', name, '.shephrd-pin'), 'utf8').trim();
  } catch {
    return null;
  }
};

test('the in-box hash check agrees with computedHash (CRLF, nested dirs, excluded names)', () => {
  const root = tmp();
  const home = path.join(root, 'home');
  fs.mkdirSync(home);
  const s = tarSkill(root, 'crlf', { 'SKILL.md': SKILL_MD('crlf').replaceAll('\n', '\r\n'), 'a/b/c.txt': 'x\n', 'metadata.json': '{}', '__pycache__/z.pyc': 'zz' });
  const r = runIn(home, skillsInstallScript([s]));
  assert.equal(r.code, 0);
  assert.match(r.err, /skill: crlf/);
  assert.equal(pinOf(home, '.claude', 'crlf'), `tar@${s.hash}`);
  fs.rmSync(root, { recursive: true, force: true });
});

test('a tarball skill installs into both roots; a re-run at the same pin touches nothing; a wrong hash is refused', () => {
  const root = tmp();
  const home = path.join(root, 'home');
  fs.mkdirSync(home);
  const s = tarSkill(root, 'copied', { 'SKILL.md': SKILL_MD('copied'), 'refs/x.md': 'x' });
  const script = skillsInstallScript([s]);
  assert.equal(runIn(home, script).code, 0);
  for (const r of ['.claude', '.agents'] as const) {
    assert.equal(pinOf(home, r, 'copied'), `tar@${s.hash}`, r);
    assert.ok(fs.existsSync(path.join(home, r, 'skills/copied/refs/x.md')), r);
  }
  // Same pin: not reinstalled (a marker file survives), but a missing agents copy is restored.
  fs.writeFileSync(path.join(home, '.claude/skills/copied/keep'), '1');
  fs.rmSync(path.join(home, '.agents'), { recursive: true });
  assert.equal(runIn(home, script).code, 0);
  assert.ok(fs.existsSync(path.join(home, '.claude/skills/copied/keep')));
  assert.equal(pinOf(home, '.agents', 'copied'), `tar@${s.hash}`);
  // A tarball that does not hash to the reviewed hash never lands.
  const home2 = path.join(root, 'home2');
  fs.mkdirSync(home2);
  const r2 = runIn(home2, skillsInstallScript([{ ...s, hash: 'f'.repeat(64) }]));
  assert.equal(r2.code, 0);
  assert.match(r2.err, /warning: skill copied did not install/);
  assert.equal(pinOf(home2, '.claude', 'copied'), null);
  assert.ok(!fs.existsSync(path.join(home2, '.claude/skills/copied')));
  fs.rmSync(root, { recursive: true, force: true });
});

test('a tarball with a symlink is refused in the box', () => {
  const root = tmp();
  const home = path.join(root, 'home');
  fs.mkdirSync(home);
  const s = tarSkill(root, 'linky', { 'SKILL.md': SKILL_MD('linky') });
  fs.symlinkSync('/etc/passwd', path.join(root, 'store-linky', 'evil'));
  execFileSync('tar', ['-cf', s.tarPath, '-C', path.join(root, 'store-linky'), '.']);
  const r = runIn(home, skillsInstallScript([s]));
  assert.match(r.err, /did not install/);
  assert.ok(!fs.existsSync(path.join(home, '.claude/skills/linky')));
  fs.rmSync(root, { recursive: true, force: true });
});

test('a git skill: installs at its pin, refuses a tree mismatch, skips at a matching pin', () => {
  const fx = makeFixture();
  try {
    const ref = fx.commit('o/r', { 'skills/demo/SKILL.md': SKILL_MD('demo'), 'skills/demo/a.md': 'a' });
    const treeSha = execFileSync('git', ['-C', path.join(fx.root, 'work/o__r'), 'rev-parse', 'HEAD:skills/demo'], { encoding: 'utf8' }).trim();
    const base = fx.base;
    const spec: BoxSkillSpec = { name: 'demo', repo: 'o/r', ref, path: 'skills/demo', treeSha };
    const home = path.join(fx.root, 'boxhome');
    fs.mkdirSync(home);
    const script = skillsInstallScript([spec]);
    assert.equal(runIn(home, script, base).code, 0);
    assert.equal(pinOf(home, '.claude', 'demo'), `o/r@${ref}#${treeSha}`);
    assert.equal(pinOf(home, '.agents', 'demo'), `o/r@${ref}#${treeSha}`);
    // Pin match: the repo can vanish and the install is still a no-op success.
    fs.renameSync(path.join(fx.root, 'gh'), path.join(fx.root, 'gh.off'));
    const again = runIn(home, script, base);
    fs.renameSync(path.join(fx.root, 'gh.off'), path.join(fx.root, 'gh'));
    assert.match(again.err, /skill: demo/);
    // Tree mismatch: nothing installed, the rest of the script goes on.
    const home2 = path.join(fx.root, 'boxhome2');
    fs.mkdirSync(home2);
    fx.commit('o/r', { 'skills/demo/SKILL.md': SKILL_MD('demo'), 'skills/demo/a.md': 'a' });
    const bad = runIn(home2, skillsInstallScript([{ ...spec, treeSha: '0'.repeat(40) }]), base);
    assert.equal(bad.code, 0);
    assert.match(bad.err, /warning: skill demo did not install/);
    assert.ok(!fs.existsSync(path.join(home2, '.claude/skills/demo')));
  } finally {
    fx.cleanup();
  }
});

test('a denied or malformed registry skill is a warning, never an exception, and the others still install', () => {
  const root = tmp();
  const ok = tarSkill(root, 'fine', { 'SKILL.md': SKILL_MD('fine') });
  const big = path.join(root, 'big.tar');
  fs.writeFileSync(big, Buffer.alloc(MAX_SKILL_TAR_BYTES + 1));
  const script = skillsInstallScript([
    { name: 'composio-cli', hash: 'a'.repeat(64), tarPath: ok.tarPath },
    { name: 'asc-cli-usage', repo: 'a/b', ref: 'f'.repeat(40), path: 'x' },
    { name: "x'; rm -rf ~ #", repo: 'a/b', ref: 'f'.repeat(40), path: 'x' },
    { name: 'badref', repo: 'a/b', ref: 'main', path: 'x' },
    { name: 'badpath', repo: 'a/b', ref: 'f'.repeat(40), path: '../x' },
    { name: 'badrepo', repo: "a/b'", ref: 'f'.repeat(40), path: 'x' },
    { name: 'badtree', repo: 'a/b', ref: 'f'.repeat(40), path: 'x', treeSha: 'zz' },
    { name: 'toobig', hash: 'a'.repeat(64), tarPath: big },
    { name: 'gone', hash: 'a'.repeat(64), tarPath: path.join(root, 'nope.tar') },
    ok,
  ]);
  assert.ok(!script.includes('rm -rf ~'));
  for (const bad of ['composio-cli', 'asc-cli-usage', 'badref', 'badpath', 'badrepo', 'badtree', 'toobig', 'gone']) {
    assert.match(script, new RegExp(`warning: skill ${bad} not installed`), bad);
    assert.ok(!script.includes(`install_skill '${bad}'`) && !script.includes(`install_tar_skill '${bad}'`), bad);
  }
  const home = path.join(root, 'home');
  fs.mkdirSync(home);
  const r = runIn(home, script);
  assert.equal(r.code, 0);
  assert.ok(fs.existsSync(path.join(home, '.claude/skills/fine/SKILL.md')));
  fs.rmSync(root, { recursive: true, force: true });
});

test('a Worker box and a Session box both get the registry skills; NoMac gets no skills of its own', async () => {
  const root = tmp();
  const reg = tarSkill(root, 'registry-skill', { 'SKILL.md': SKILL_MD('registry-skill') });
  const p = new FakeProvider();
  p.handlers.push({ match: 'SHEPHRD_PREWORK_OK', reply: () => ({ code: 0, stdout: 'SHEPHRD_PREWORK_OK\n', stderr: '' }) });
  const boxes = new CloudBoxes(p, {
    caps: () => ({ maxBoxes: 4, dailyUsd: 5 }),
    settings: () => ({ snapshot: 's', template: null, vcpus: 2, memMib: 4096, autoSuspendMin: 10, deleteAfterHours: 48 }),
    nomac: async () => null,
    skills: () => [reg],
  });
  const base = { workspaceId: 'wH', repo: 'makerdock/shephrd', base: 'main', brief: 'b' };
  const session = await boxes.start({ ...base, sessionId: 'r_1', branch: 'feat/a-1abc' });
  const worker = await boxes.start({ ...base, sessionId: 'wk_1', branch: 'feat/b-2abc', parentPaneId: 'p1' });
  for (const b of [session.box, worker.box]) {
    const script = p.calls.find((c) => c.op === 'exec' && c.args[0] === b.id)!.args[1] as string;
    assert.ok(script.includes(`install_tar_skill 'registry-skill' '${reg.hash}'`), b.id);
  }
  // A registry that can't be read never blocks a box: it falls back to the built-ins.
  const broken = new CloudBoxes(p, { caps: () => ({ maxBoxes: 9, dailyUsd: 5 }), settings: () => ({ snapshot: 's', template: null, vcpus: 2, memMib: 4096, autoSuspendMin: 10, deleteAfterHours: 48 }), nomac: async () => null, skills: () => { throw new Error('boom'); } });
  const errs = console.error;
  console.error = () => {};
  try {
    const { box } = await broken.start({ ...base, sessionId: 'r_3', branch: 'feat/c-3abc' });
    assert.ok((p.calls.find((c) => c.op === 'exec' && c.args[0] === box.id)!.args[1] as string).includes("install_skill 'fleet-task'"));
  } finally {
    console.error = errs;
  }
  // NoMac is an exec target: it installs nothing into ~/.claude or ~/.agents.
  assert.ok(!/skills/.test(ensureNomacScript()));
  const withNomac = preworkScript({ ...base, branch: 'feat/d-4abc', nomac: true, skills: [reg] });
  assert.equal(withNomac.split('install_tar_skill \'registry-skill\'').length - 1, 1);
  fs.rmSync(root, { recursive: true, force: true });
});
