import assert from 'node:assert/strict';
import { test } from 'node:test';
import { execFileSync, spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { buildInventory, clearInventoryCache } from '../capabilities/inventory.ts';
import { linkBuiltinSkills } from '../skills/builtin-link.ts';
import { mergeBoxSkills } from './lifecycle.ts';
import { PLUGIN_DIR, PLUGIN_SKILLS, ensureToolsScript, pluginRefreshScript, pluginSkillsInstallScript, preworkScript } from './prework.ts';

const REPO = path.resolve(import.meta.dirname, '../../..');
const SRC = path.join(REPO, 'plugins/claude-code/skills/plan-lens');
const tmp = () => fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'shephrd-plugin-skills-')));
const git = (...a: string[]) => execFileSync('git', a, { cwd: REPO, encoding: 'utf8' });

test('plan-lens is a built-in plugin skill: one source in the plugin, the repo copy is a symlink to it', () => {
  assert.deepEqual([...PLUGIN_SKILLS], ['plan-lens', 'awwwards']);
  const link = path.join(REPO, '.claude/skills/plan-lens');
  assert.ok(fs.lstatSync(link).isSymbolicLink());
  assert.equal(fs.realpathSync(link), SRC);
  assert.match(git('ls-files', '-s', '.claude/skills/plan-lens'), /^120000 /);
  // The exec bit survives git (and so git archive, the box's plugin refresh).
  assert.match(git('ls-files', '-s', 'plugins/claude-code/skills/plan-lens/scripts/build.py'), /^100755 /);
  for (const f of ['SKILL.md', 'assets/template.html', 'assets/plan-lens.css', 'assets/plan-lens.js', 'scripts/build.py', 'examples/wallet-follow.html', 'examples/wallet-follow.content.html']) assert.ok(fs.existsSync(path.join(SRC, f)), f);
  assert.equal(fs.statSync(path.join(SRC, 'scripts/build.py')).mode & 0o111, 0o111);
});

test('prework refreshes the plugin, then links plan-lens, then installs the pinned skills; python is ensured', () => {
  const s = preworkScript(okInput());
  const at = (x: string) => {
    const i = s.indexOf(x);
    assert.ok(i >= 0, x);
    return i;
  };
  assert.ok(at('refresh_plugin() {') < at("link_plugin_skill 'plan-lens'") && at("link_plugin_skill 'plan-lens'") < at('install_skill() {'));
  assert.ok(at('ensure_python() {') < at('refresh_plugin() {'));
  assert.match(ensureToolsScript(), /ensure_python \|\| echo 'warning: python3 is missing/);
  assert.match(pluginSkillsInstallScript(), new RegExp(`${PLUGIN_DIR}/plugins/claude-code/skills`));
  assert.match(pluginSkillsInstallScript(['bad name']), /not linked/);
  assert.doesNotMatch(pluginSkillsInstallScript(['bad name']), /link_plugin_skill 'bad name'/);
  assert.ok(pluginRefreshScript('main').includes('plugins/claude-code'));
});

function okInput() {
  return { repo: 'a/b', branch: 'feat/x', base: 'main', brief: 'hi' } as Parameters<typeof preworkScript>[0];
}

test('the box script links plan-lens (bare name) to the plugin files, in both skill roots, idempotently', () => {
  const root = tmp();
  const home = path.join(root, 'home');
  const plugin = path.join(root, 'plugin');
  fs.mkdirSync(home, { recursive: true });
  fs.mkdirSync(path.join(plugin, 'plugins/claude-code/skills'), { recursive: true });
  fs.cpSync(SRC, path.join(plugin, 'plugins/claude-code/skills/plan-lens'), { recursive: true });
  const script = pluginSkillsInstallScript().replaceAll(PLUGIN_DIR, plugin);
  for (let i = 0; i < 2; i++) {
    const r = spawnSync('bash', ['-s'], { input: script, env: { ...process.env, HOME: home }, encoding: 'utf8' });
    assert.equal(r.status, 0, r.stderr);
    for (const sub of ['.claude', '.agents']) {
      const p = path.join(home, sub, 'skills', 'plan-lens');
      assert.ok(fs.lstatSync(p).isSymbolicLink());
      assert.equal(fs.realpathSync(p), path.join(plugin, 'plugins/claude-code/skills/plan-lens'));
      assert.equal(fs.statSync(path.join(p, 'scripts/build.py')).mode & 0o111, 0o111);
    }
  }
  // The refresh failed and the snapshot has no plugin: a warning, exit 0, nothing linked.
  const home2 = path.join(root, 'home2');
  fs.mkdirSync(home2);
  const r = spawnSync('bash', ['-s'], { input: pluginSkillsInstallScript().replaceAll(PLUGIN_DIR, path.join(root, 'nope')), env: { ...process.env, HOME: home2 }, encoding: 'utf8' });
  assert.equal(r.status, 0);
  assert.match(r.stderr, /plugin skill plan-lens not linked/);
  assert.ok(!fs.existsSync(path.join(home2, '.claude/skills/plan-lens')));
});

test('a registry skill named plan-lens is not sent to a box (the built-in wins)', () => {
  const dup = { name: 'plan-lens', hash: 'a'.repeat(64), tarPath: '/x.tar' };
  const other = { name: 'other', hash: 'b'.repeat(64), tarPath: '/y.tar' };
  const names = mergeBoxSkills([dup, other]).map((k) => k.name);
  assert.ok(!names.includes('plan-lens'));
  assert.deepEqual(names, ['fleet-dispatch', 'fleet-task', 'to-issues', 'other']);
});

test('a Session in a Workspace that is not shephrd sees plan-lens, as shephrd:plan-lens and (linked) bare', () => {
  clearInventoryCache();
  const root = tmp();
  const home = path.join(root, 'home');
  const other = path.join(root, 'other-repo');
  fs.mkdirSync(other, { recursive: true });
  fs.mkdirSync(path.join(home, '.claude/plugins'), { recursive: true });
  fs.writeFileSync(path.join(home, '.claude/settings.json'), JSON.stringify({ enabledPlugins: { 'shephrd@shephrd': true } }));
  fs.writeFileSync(path.join(home, '.claude/plugins/installed_plugins.json'), JSON.stringify({ version: 2, plugins: { 'shephrd@shephrd': [{ scope: 'user', installPath: path.join(REPO, 'plugins/claude-code') }] } }));
  const linked = linkBuiltinSkills({ repoRoot: REPO, home });
  assert.equal(linked.length, 4);
  assert.deepEqual(linkBuiltinSkills({ repoRoot: REPO, home }), [], 'second run changes nothing');
  const inv = buildInventory({ home, dataDir: path.join(root, 'data'), projectDirs: [other] });
  const names = inv.skills.map((k) => k.name);
  assert.ok(names.includes('shephrd:plan-lens'), names.join());
  assert.ok(names.includes('plan-lens'), names.join());
  assert.equal(fs.realpathSync(path.join(home, '.claude/skills/plan-lens')), SRC);
  // A user's own folder is never replaced.
  const home2 = path.join(root, 'home2');
  fs.mkdirSync(path.join(home2, '.claude/skills/plan-lens'), { recursive: true });
  assert.equal(linkBuiltinSkills({ repoRoot: REPO, home: home2 }).length, 3);
  assert.ok(!fs.lstatSync(path.join(home2, '.claude/skills/plan-lens')).isSymbolicLink());
});

test('build.py runs with python3 -I and no network, on the shipped example', () => {
  const out = path.join(tmp(), 'out.html');
  const env = { PATH: process.env.PATH ?? '', HOME: tmp(), HTTP_PROXY: 'http://127.0.0.1:9', HTTPS_PROXY: 'http://127.0.0.1:9', http_proxy: 'http://127.0.0.1:9', https_proxy: 'http://127.0.0.1:9' };
  const r = spawnSync('python3', ['-I', path.join(SRC, 'scripts/build.py'), path.join(SRC, 'examples/wallet-follow.content.html'), out], { env, encoding: 'utf8' });
  assert.equal(r.status, 0, r.stdout + r.stderr);
  assert.equal(fs.readFileSync(out, 'utf8'), fs.readFileSync(path.join(SRC, 'examples/wallet-follow.html'), 'utf8'));
  // Only the standard library: no pip package, no fetch.
  const imports = [...fs.readFileSync(path.join(SRC, 'scripts/build.py'), 'utf8').matchAll(/^(?:import|from) (\w+)/gm)].map((m) => m[1]);
  assert.deepEqual(imports.sort(), ['json', 'pathlib', 're', 'sys']);
});

test('a fresh box: the install script alone makes /awwwards resolve from the checkout, with no other step', () => {
  const root = tmp();
  const home = path.join(root, 'home');
  const plugin = path.join(root, 'plugin');
  fs.mkdirSync(home, { recursive: true });
  fs.mkdirSync(path.join(plugin, 'plugins/claude-code'), { recursive: true });
  fs.cpSync(path.join(REPO, 'plugins/claude-code/skills'), path.join(plugin, 'plugins/claude-code/skills'), { recursive: true });
  const r = spawnSync('bash', ['-s'], { input: pluginSkillsInstallScript().replaceAll(PLUGIN_DIR, plugin), env: { ...process.env, HOME: home }, encoding: 'utf8' });
  assert.equal(r.status, 0, r.stderr);
  for (const sub of ['.claude', '.agents']) {
    const file = path.join(home, sub, 'skills/awwwards/SKILL.md');
    assert.equal(fs.readFileSync(file, 'utf8'), fs.readFileSync(path.join(REPO, 'plugins/claude-code/skills/awwwards/SKILL.md'), 'utf8'));
  }
  // No tarball path: a registry skill of that name is not sent, and nothing else carries it.
  assert.ok(!mergeBoxSkills([]).some((k) => k.name === 'awwwards'));
});
