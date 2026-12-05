import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import type { InstalledSkill, SkillReview } from '@shephrd/shared';
import { createUpdates, readCheckUpdates, startUpdateTimer, UpdateError, writeCheckUpdates, type UpdateRegistry } from './updates.ts';
import type { RemoteFile } from './remote.ts';

const g = (cwd: string, ...a: string[]) =>
  execFileSync('git', ['-c', 'user.email=t@t', '-c', 'user.name=t', ...a], { cwd, encoding: 'utf8', env: { ...process.env, GIT_CONFIG_GLOBAL: '/dev/null' } }).trim();

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 't4-'));
const work = path.join(tmp, 'work');
const bare = path.join(tmp, 'owner', 'repo.git');
fs.mkdirSync(path.join(work, 'skills/demo'), { recursive: true });
fs.mkdirSync(bare, { recursive: true });
g(bare, 'init', '--bare', '-q', '-b', 'main');
g(bare, 'config', 'uploadpack.allowFilter', 'true');
g(bare, 'config', 'uploadpack.allowAnySHA1InWant', 'true');
g(work, 'init', '-q', '-b', 'main');
fs.writeFileSync(path.join(work, 'skills/demo/SKILL.md'), '---\nname: demo\n---\nv1\n');
fs.writeFileSync(path.join(work, 'skills/demo/old.md'), 'old\n');
fs.writeFileSync(path.join(work, 'README.md'), 'r1\n');
g(work, 'add', '-A');
g(work, 'commit', '-qm', 'one');
g(work, 'remote', 'add', 'origin', bare);
g(work, 'push', '-q', 'origin', 'main');
const c1 = g(work, 'rev-parse', 'HEAD');
const tree1 = g(work, 'rev-parse', 'HEAD:skills/demo');

const remote = { remoteUrl: (repo: string) => `file://${path.join(tmp, `${repo}.git`)}`, allowProtocol: 'user' as const };

const computeHash = (files: RemoteFile[]) =>
  crypto.createHash('sha256').update(JSON.stringify([...files].sort((a, b) => a.path.localeCompare(b.path)).map((f) => [f.path, f.content.toString('utf8')]))).digest('hex');

function fakeRegistry(initial: InstalledSkill) {
  const skills = new Map([[initial.id, structuredClone(initial)]]);
  const staged: { id: string; ref: string; hash: string }[] = [];
  const reg: UpdateRegistry = {
    list: () => [...skills.values()],
    get: (id) => skills.get(id),
    setUpdate(id, update) {
      const s = skills.get(id);
      if (!s) return undefined;
      if (update) s.update = update;
      else delete s.update;
      return s;
    },
    stageUpdate(id, next) {
      staged.push({ id, ref: next.ref, hash: next.hash });
      const old = skills.get(id)!;
      // The new version is pending-review; the old pin stays enabled (T2's data model decides how it is stored).
      return { ...old, state: 'enabled', update: { ref: next.ref, hash: next.hash, foundAt: 1 } };
    },
    storedFiles: () =>
      new Map(
        [['SKILL.md', '---\nname: demo\n---\nv1\n'], ['old.md', 'old\n']].map(([p, c]) => [p!, crypto.createHash('sha256').update(c!).digest('hex')]),
      ),
    computeHash,
    review: (id) => ({ skill: skills.get(id)!, files: [], flags: [] }) as SkillReview,
  };
  return { reg, skills, staged };
}

const installed: InstalledSkill = {
  id: 'owner-repo-demo',
  name: 'demo',
  description: '',
  scope: 'user',
  state: 'enabled',
  source: { kind: 'github', repo: 'owner/repo', skillId: 'demo', path: 'skills/demo', ref: c1, treeSha: tree1 },
  hash: 'pinned-hash',
  cloud: false,
  flags: [],
};

test('check: nothing moved, and an unrelated commit (same folder tree) records nothing', async () => {
  const { reg, skills } = fakeRegistry(installed);
  const u = createUpdates({ registry: reg, remote });
  assert.equal((await u.check(installed.id)).update, undefined);
  fs.writeFileSync(path.join(work, 'README.md'), 'r2\n');
  g(work, 'commit', '-qam', 'readme only');
  g(work, 'push', '-q', 'origin', 'main');
  assert.equal((await u.check(installed.id)).update, undefined);
  assert.equal(skills.get(installed.id)!.source.ref, c1);
});

test('check records update when the skill folder changed — and never applies it', async () => {
  fs.writeFileSync(path.join(work, 'skills/demo/SKILL.md'), '---\nname: demo\n---\nv2\n');
  fs.rmSync(path.join(work, 'skills/demo/old.md'));
  fs.writeFileSync(path.join(work, 'skills/demo/new.sh'), '#!/bin/sh\n');
  g(work, 'add', '-A');
  g(work, 'commit', '-qm', 'v2');
  g(work, 'push', '-q', 'origin', 'main');
  const c2 = g(work, 'rev-parse', 'HEAD');
  const { reg, skills, staged } = fakeRegistry(installed);
  const before = JSON.stringify({ ...skills.get(installed.id), update: undefined });
  const u = createUpdates({ registry: reg, remote, now: () => 42 });
  const out = await u.check(installed.id);
  assert.deepEqual(out.update, { ref: c2, hash: g(work, 'rev-parse', 'HEAD:skills/demo'), foundAt: 42 });
  // never-apply: pin, hash, state and treeSha untouched, nothing staged, no store write
  assert.equal(JSON.stringify({ ...skills.get(installed.id), update: undefined }), before);
  assert.equal(out.state, 'enabled');
  assert.equal(staged.length, 0);
  (globalThis as { __c2?: string }).__c2 = c2;
});

test('check: an unreachable remote keeps the entry as it was', async () => {
  const { reg } = fakeRegistry(installed);
  const u = createUpdates({ registry: reg, remote: { ...remote, remoteUrl: () => path.join(tmp, 'nope.git') } });
  assert.equal((await u.check(installed.id)).update, undefined);
  await assert.rejects(u.check('missing'), (e: UpdateError) => e.status === 404);
});

test('review?to=: diffFrom lists added, modified and removed files vs the reviewed pin', async () => {
  const c2 = (globalThis as { __c2?: string }).__c2!;
  const { reg } = fakeRegistry(installed);
  const u = createUpdates({ registry: reg, remote });
  const r = await u.reviewWithDiff(installed.id, c2);
  assert.deepEqual(r.diffFrom!.changed, [
    { path: 'SKILL.md', status: 'modified' },
    { path: 'new.sh', status: 'added' },
    { path: 'old.md', status: 'removed' },
  ]);
  assert.equal(r.diffFrom!.ref, c2);
  await assert.rejects(u.reviewWithDiff(installed.id, 'main'), (e: UpdateError) => e.status === 400);
});

test('update: 409 on hash mismatch; on success it stages pending-review and the old pin stays enabled', async () => {
  const c2 = (globalThis as { __c2?: string }).__c2!;
  const { reg, skills, staged } = fakeRegistry(installed);
  const u = createUpdates({ registry: reg, remote });
  await assert.rejects(u.applyUpdate(installed.id, { toRef: c2, reviewedHash: 'wrong' }), (e: UpdateError) => e.status === 409);
  assert.equal(staged.length, 0);
  const real = (await u.reviewWithDiff(installed.id, c2)).diffFrom!.hash;
  await u.applyUpdate(installed.id, { toRef: c2, reviewedHash: real });
  assert.deepEqual(staged, [{ id: installed.id, ref: c2, hash: real }]);
  // The adapter itself never edits the pin or the state: only stageUpdate (T2) may.
  const pinned = skills.get(installed.id)!;
  assert.equal(pinned.state, 'enabled');
  assert.equal(pinned.source.ref, c1);
  assert.equal(pinned.hash, 'pinned-hash');
  await assert.rejects(u.applyUpdate(installed.id, { toRef: 'HEAD', reviewedHash: real }), (e: UpdateError) => e.status === 400);
});

test('setting skills.checkUpdates defaults on; the timer honors it', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 't4s-'));
  assert.equal(readCheckUpdates(dir), true);
  let runs = 0;
  const stop = startUpdateTimer({ checkAll: async () => void runs++ }, dir, { intervalMs: 20, firstMs: 5 });
  await new Promise((r) => setTimeout(r, 60));
  const on = runs;
  assert.ok(on >= 1);
  writeCheckUpdates(dir, false);
  assert.equal(readCheckUpdates(dir), false);
  await new Promise((r) => setTimeout(r, 60));
  stop();
  assert.equal(runs, on);
});
