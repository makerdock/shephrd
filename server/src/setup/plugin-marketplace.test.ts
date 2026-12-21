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
  const o = { configDir: f.configDir, root: f.repo };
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
  const o = { configDir: f.configDir, root: f.repo };
  assert.equal(marketplaceProblem(o), null);
  assert.deepEqual(ensureShephrdMarketplace(o), []);
  const empty = { configDir: path.join(f.root, 'nothing'), root: f.repo };
  assert.equal(marketplaceProblem(empty), null);
  fs.writeFileSync(path.join(f.configDir, 'settings.json'), '{not json');
  assert.deepEqual(ensureShephrdMarketplace(o), []);
  assert.equal(fs.readFileSync(path.join(f.configDir, 'settings.json'), 'utf8'), '{not json');
});

test('when the repo root has no manifest the repair fails and the problem stays visible', () => {
  const f = fixture('/gone-dir');
  const o = { configDir: f.configDir, root: path.join(f.root, 'no-repo') };
  assert.deepEqual(ensureShephrdMarketplace(o), []);
  assert.match(marketplaceProblem(o) ?? '', /marketplace remove shephrd/);
});
