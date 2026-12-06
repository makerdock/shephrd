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

  it('the brief footer tells every Session to use the helper', () => {
    for (const where of ['box', 'local'] as const) {
      const t = nomacFooter(where);
      assert.match(t, /mac\/scripts\/nomac-run\.sh/);
      assert.match(t, /clean tree/);
      assert.ok(!t.includes('`nomac sync .`'));
    }
  });
});
