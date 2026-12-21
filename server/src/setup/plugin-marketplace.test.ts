import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import { ensureShephrdMarketplace, marketplaceProblem } from './plugin-marketplace.ts';

function fixture(dirSource: string) {
  const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'shephrd-mkt-')));
  const configDir = path.join(root, 'claude');
  const repo = path.join(root, 'repo');
  fs.mkdirSync(path.join(repo, '.claude-plugin'), { recursive: true });
  fs.writeFileSync(path.join(repo, '.claude-plugin', 'marketplace.json'), '{"name":"shephrd","plugins":[]}');
  fs.mkdirSync(path.join(configDir, 'plugins'), { recursive: true });
  fs.writeFileSync(path.join(configDir, 'settings.json'), JSON.stringify({ theme: 'dark', extraKnownMarketplaces: { shephrd: { source: { source: 'directory', path: dirSource } }, other: { source: { source: 'github', repo: 'a/b' } } } }));
  fs.writeFileSync(path.join(configDir, 'plugins', 'known_marketplaces.json'), JSON.stringify({ shephrd: { source: { source: 'directory', path: dirSource }, installLocation: dirSource, lastUpdated: '2026-12-05T00:00:00.000Z' }, other: { source: { source: 'github', repo: 'a/b' }, installLocation: '/gone' } }));
  return { configDir, repo, root };
}

test('a marketplace pointing at a deleted directory is detected, repaired to the repo root, and left alone after', () => {
  const f = fixture('/root/projects/shephrd-dev-deleted');
  const o = { configDir: f.configDir, root: f.repo, home: f.root, tmpDirs: [] };
  assert.match(marketplaceProblem(o) ?? '', /shephrd-dev-deleted/);
  assert.equal(ensureShephrdMarketplace(o).length, 2);
  assert.equal(marketplaceProblem(o), null);
  const s = JSON.parse(fs.readFileSync(path.join(f.configDir, 'settings.json'), 'utf8'));
  const k = JSON.parse(fs.readFileSync(path.join(f.configDir, 'plugins', 'known_marketplaces.json'), 'utf8'));
  assert.equal(s.extraKnownMarketplaces.shephrd.source.path, f.repo);
  assert.equal(s.theme, 'dark');
  assert.equal(s.extraKnownMarketplaces.other.source.repo, 'a/b');
  assert.equal(k.shephrd.installLocation, f.repo);
  assert.equal(k.shephrd.source.path, f.repo);
  assert.equal(k.other.installLocation, '/gone', 'other marketplaces are untouched');
  // Idempotent: a second run changes nothing.
  assert.deepEqual(ensureShephrdMarketplace(o), []);
});

test('a healthy marketplace, a missing one and an unreadable file are not touched', () => {
  const f = fixture('/placeholder');
  fs.writeFileSync(path.join(f.configDir, 'settings.json'), JSON.stringify({ extraKnownMarketplaces: { shephrd: { source: { source: 'directory', path: f.repo } } } }));
  fs.writeFileSync(path.join(f.configDir, 'plugins', 'known_marketplaces.json'), JSON.stringify({ shephrd: { source: { source: 'directory', path: f.repo }, installLocation: f.repo } }));
  const o = { configDir: f.configDir, root: f.repo, home: f.root, tmpDirs: [] };
  assert.equal(marketplaceProblem(o), null);
  assert.deepEqual(ensureShephrdMarketplace(o), []);
  const empty = { ...o, configDir: path.join(f.root, 'nothing') };
  assert.equal(marketplaceProblem(empty), null);
  fs.writeFileSync(path.join(f.configDir, 'settings.json'), '{not json');
  assert.deepEqual(ensureShephrdMarketplace(o), []);
  assert.equal(fs.readFileSync(path.join(f.configDir, 'settings.json'), 'utf8'), '{not json');
  // The malformed file is left alone but named in the warning.
  assert.match(marketplaceProblem(o) ?? '', /settings\.json is not valid JSON/);
});

test('when the repo root has no manifest the repair fails and the problem stays visible', () => {
  const f = fixture('/gone-dir');
  const o = { configDir: f.configDir, root: path.join(f.root, 'no-repo'), home: f.root, tmpDirs: [] };
  assert.deepEqual(ensureShephrdMarketplace(o), []);
  assert.match(marketplaceProblem(o) ?? '', /marketplace remove shephrd/);
});

test('never writes a temporary path into Claude config: tmp dirs, Shephrd worktrees and git worktrees are refused', () => {
  const f = fixture('/gone-dir');
  const before = fs.readFileSync(path.join(f.configDir, 'settings.json'), 'utf8');
  // The real temp dir (the default rule): the fixture repo lives under os.tmpdir().
  const tmpOpts = { configDir: f.configDir, root: f.repo, home: f.root };
  assert.deepEqual(ensureShephrdMarketplace(tmpOpts), []);
  assert.match(marketplaceProblem(tmpOpts) ?? '', /can't repair it: .*temporary directory/);
  // A Shephrd Session worktree under ~/.shephrd/worktrees.
  const wt = path.join(f.root, '.shephrd', 'worktrees', 'w1');
  fs.mkdirSync(path.join(wt, '.claude-plugin'), { recursive: true });
  fs.writeFileSync(path.join(wt, '.claude-plugin', 'marketplace.json'), '{}');
  const o = { configDir: f.configDir, root: wt, home: f.root, tmpDirs: [] };
  assert.deepEqual(ensureShephrdMarketplace(o), []);
  assert.match(marketplaceProblem(o) ?? '', /Session worktree/);
  // A git worktree (`.git` is a file) with no known main checkout.
  const gw = path.join(f.root, 'elsewhere');
  fs.mkdirSync(path.join(gw, '.claude-plugin'), { recursive: true });
  fs.writeFileSync(path.join(gw, '.claude-plugin', 'marketplace.json'), '{}');
  fs.writeFileSync(path.join(gw, '.git'), 'gitdir: /nowhere/.git/worktrees/x\n');
  const og = { configDir: f.configDir, root: gw, home: f.root, tmpDirs: [] };
  assert.deepEqual(ensureShephrdMarketplace(og), []);
  assert.match(marketplaceProblem(og) ?? '', /git worktree, and its main checkout is not known/);
  assert.equal(fs.readFileSync(path.join(f.configDir, 'settings.json'), 'utf8'), before);
  // With the main checkout known, a git worktree falls back to it.
  fs.mkdirSync(path.join(f.repo, '.git', 'worktrees', 'x'), { recursive: true });
  fs.writeFileSync(path.join(gw, '.git'), `gitdir: ${path.join(f.repo, '.git', 'worktrees', 'x')}\n`);
  assert.equal(ensureShephrdMarketplace(og).length, 2);
  assert.equal(JSON.parse(fs.readFileSync(path.join(f.configDir, 'settings.json'), 'utf8')).extraKnownMarketplaces.shephrd.source.path, f.repo);
  assert.equal(marketplaceProblem(og), null);
});

test('a failed write leaves no .tmp file and the original intact; a file fixed meanwhile is not rewritten', () => {
  const f = fixture('/gone-dir');
  const o = { configDir: f.configDir, root: f.repo, home: f.root, tmpDirs: [] };
  const settings = path.join(f.configDir, 'settings.json');
  const known = path.join(f.configDir, 'plugins', 'known_marketplaces.json');
  // Make the rename fail: the target is a directory.
  fs.rmSync(known);
  fs.mkdirSync(known);
  const before = fs.readFileSync(settings, 'utf8');
  ensureShephrdMarketplace(o);
  assert.deepEqual(fs.readdirSync(path.dirname(known)).filter((n) => n.endsWith('.tmp')), []);
  assert.notEqual(fs.readFileSync(settings, 'utf8'), before, 'settings.json was repaired');
  // Fixed by someone else between the scan and the write: re-read, nothing to do.
  fs.writeFileSync(settings, JSON.stringify({ extraKnownMarketplaces: { shephrd: { source: { source: 'directory', path: f.repo } } } }));
  assert.deepEqual(ensureShephrdMarketplace(o).filter((x) => x === settings), []);
});
