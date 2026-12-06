import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { describe, it } from 'node:test';
import { nomacFooter } from './nomac.ts';

const scripts = path.resolve(import.meta.dirname, '../../../mac/scripts');
const put = (root: string, f: string) => (fs.mkdirSync(path.dirname(path.join(root, f)), { recursive: true }), fs.writeFileSync(path.join(root, f), 'x'));
const has = (root: string, f: string) => fs.existsSync(path.join(root, f));

describe('a NoMac run starts from a clean tree (no Mac needed)', () => {
  it('nomac-prune removes other branches\' files, keeps the worktree\'s and the build caches', () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'nomac-prune-'));
    for (const f of ['mac/Sources/A.swift', 'mac/Tests/ATests.swift', 'mobile/Sources/M.swift']) put(root, f);
    fs.writeFileSync(path.join(root, '.nomac-manifest'), 'mac/Sources/A.swift\nmac/Tests/ATests.swift\nmobile/Sources/M.swift\n');
    // Left by an earlier Session's branch on the shared Mac.
    for (const f of ['mac/Tests/HangStressTests.swift', 'mac/Sources/Shephrd/Release.swift', 'mobile/Sources/Old.swift']) put(root, f);
    for (const f of ['mac/.build/x86/out.o', 'mobile/build/dd/y']) put(root, f);
    const r = spawnSync('bash', [path.join(scripts, 'nomac-prune.sh')], { cwd: root, encoding: 'utf8' });
    assert.equal(r.status, 0, r.stderr);
    for (const f of ['mac/Sources/A.swift', 'mac/Tests/ATests.swift', 'mobile/Sources/M.swift', 'mac/.build/x86/out.o', 'mobile/build/dd/y']) assert.ok(has(root, f), f);
    for (const f of ['mac/Tests/HangStressTests.swift', 'mac/Sources/Shephrd/Release.swift', 'mobile/Sources/Old.swift']) assert.ok(!has(root, f), f);
    assert.match(r.stderr, /3 stale file/);
  });

  it('nomac-prune refuses without a manifest instead of wiping everything', () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'nomac-prune-'));
    put(root, 'mac/Sources/A.swift');
    const r = spawnSync('bash', [path.join(scripts, 'nomac-prune.sh')], { cwd: root, encoding: 'utf8' });
    assert.equal(r.status, 2);
    assert.ok(has(root, 'mac/Sources/A.swift'));
  });

  it('nomac-run syncs with --overwrite --delete, then prunes, then runs the command (fake nomac)', () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'nomac-run-'));
    const bin = path.join(root, 'bin');
    fs.mkdirSync(bin);
    fs.writeFileSync(path.join(bin, 'nomac'), '#!/bin/sh\necho "nomac $*" >> "$LOG"\n', { mode: 0o755 });
    const repo = path.join(root, 'repo');
    fs.mkdirSync(repo);
    execFileSync('git', ['init', '-q'], { cwd: repo });
    put(repo, 'mac/Sources/A.swift');
    put(repo, 'untracked.txt');
    const log = path.join(root, 'log');
    const r = spawnSync('bash', [path.join(scripts, 'nomac-run.sh'), 'cd mac && swift test --filter X'], { cwd: repo, encoding: 'utf8', env: { ...process.env, PATH: `${bin}:${process.env.PATH}`, LOG: log } });
    assert.equal(r.status, 0, r.stderr);
    const calls = fs.readFileSync(log, 'utf8').trim().split('\n');
    assert.deepEqual(calls, ['nomac sync . --overwrite --delete', "nomac exec --wait 600 -- bash -c export NOMAC_OUT='nomac-out'; rm -rf 'nomac-out' && mkdir -p 'nomac-out' && bash mac/scripts/nomac-prune.sh && cd mac && swift test --filter X", 'nomac pull ./nomac-out']);
    assert.deepEqual(fs.readFileSync(path.join(repo, '.nomac-manifest'), 'utf8').trim().split('\n').sort(), ['mac/Sources/A.swift', 'untracked.txt']);
  });

  it('the brief footer tells every Session to use the helper', () => {
    for (const where of ['box', 'local'] as const) {
      const t = nomacFooter(where);
      assert.match(t, /mac\/scripts\/nomac-run\.sh/);
      assert.match(t, /clean tree|stale/);
      assert.ok(!t.includes('`nomac sync .`'));
    }
  });
});
