import './test-data-dir.ts';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import fs from 'node:fs';
import { test } from 'node:test';
import type { MigrationJob, MigrationManifest } from '@shephrd/shared';
import { isAllowed, LAN_ALLOWLIST } from '../lan/app.ts';
import { Exports } from './exports.ts';
import { assistBrief, Jobs } from './jobs.ts';
import { readManifest } from './manifest.ts';
import { exportRecords } from './records.ts';
import { migrationRoutes, type MigrationServices } from './routes.ts';
import { cloneTo, commit, destHost, machine, moveAll, remoteRepo, rows, sourceHost } from './test-fixtures.ts';

/** The fault matrix, part three: rows that need no second server (scope, paths in a manifest, the agent fallback). */

test('scope', () => {
  // Every route the migration router has, read from the router itself, so a new one can't be left out.
  const stack = (migrationRoutes({} as MigrationServices) as unknown as { stack: { route?: { path: string; methods: Record<string, boolean> } }[] }).stack;
  const routes = stack.flatMap((l) => (l.route ? Object.keys(l.route.methods).map((m) => [m.toUpperCase(), `/api${l.route!.path.replace(/:\w+/g, 'x')}`] as const) : []));
  assert.equal(routes.length, 20);
  for (const [method, at] of routes) assert.equal(isAllowed(method, at), false, `${method} ${at} is reachable from a phone`);
  assert.ok(!LAN_ALLOWLIST.some((r) => /migration/i.test(r.pattern.source)));
  // The localhost guard is the file lan.test.ts pins.
  const pinned = /assert\.equal\(hash, '([0-9a-f]{64})'\)/.exec(fs.readFileSync(new URL('../lan/lan.test.ts', import.meta.url), 'utf8'))![1];
  assert.equal(createHash('sha256').update(fs.readFileSync(new URL('../http/guard.ts', import.meta.url))).digest('hex'), pinned);
});

test('traversal: paths in a manifest', () => {
  const places = { root: '/Users/ann/code/app', worktrees: '/Users/ann/.shephrd/worktrees/app', home: '/Users/ann' };
  const base = (): MigrationManifest => ({
    format: 'shephrd-migration', version: 1, exportId: 'a'.repeat(32), createdAt: 1, source: { serverId: 's', name: 'Old Mac' }, repo: { key: 'github.com/a/app', owner: 'a', repo: 'app' },
    workspace: { id: 'wT', name: 'app', archived: false }, playbookOverride: null, blobs: [], handoffs: [],
    git: { branches: [{ name: 'main', head: 'a'.repeat(40), pushed: true }], worktrees: [{ path: '{{shephrd:root}}', branch: 'main', head: 'a'.repeat(40), snapshot: null, tree: null }], stashes: [], bundleSha256: null },
    ...exportRecords('wT', places, []),
  });
  const blob = (p: string, n = 1) => ({ sha256: String(n).repeat(64).slice(0, 64), bytes: 1, kind: 'upload' as const, path: p });
  const withBlobs = (...b: ReturnType<typeof blob>[]) => ({ ...base(), blobs: b });
  assert.equal(readManifest(withBlobs(blob('0123456789abcdef.txt'), blob('dir/ok.txt', 2))).blobs.length, 2);
  for (const p of ['../x', 'a/../../x', '/etc/passwd', 'a\\..\\x', 'a/.git/config', '.git', 'a//b', './a', 'a/\x00b', 'x'.repeat(513)]) assert.throws(() => readManifest(withBlobs(blob(p))), /file entry is malformed/, JSON.stringify(p));
  // Pinned: any segment starting with .git is refused, .github and .gitignore too.
  for (const p of ['.github/workflows/x.yml', 'a/.gitignore']) assert.throws(() => readManifest(withBlobs(blob(p))), /malformed/, p);
  // One path twice, by case or by Unicode normalisation: a later file would replace a checked one on macOS.
  assert.throws(() => readManifest(withBlobs(blob('Read.txt'), blob('read.TXT', 2))), /two files share a path/);
  assert.throws(() => readManifest(withBlobs(blob('café.txt'), blob('café.txt', 2))), /two files share a path/);
});

test('bounded fallback', async () => {
  const remote = remoteRepo();
  const job = async (n: string, o: Parameters<typeof destHost>[1]) => {
    const [a, b] = [machine(remote, `a${n}`), machine(remote, `b${n}`)];
    cloneTo(a);
    commit(a.root, `${n}.txt`, `${n}\n`);
    rows(`wF${n}S`);
    const to = new Jobs(destHost(b, o));
    return { to, job: (await moveAll(new Exports(sourceHost(a, { ws: `wF${n}S`, serverId: `src-${n}` })), to, `wF${n}S`)).job };
  };
  const started: string[] = [];
  const startAssist = async (o: { brief: string }) => {
    started.push(o.brief);
    return 'pane';
  };
  // A job blocked on the GitHub login, and one paused for disk: no agent is offered for either.
  const blocked = await job('1', { ws: 'wF1D', login: async () => 'signed-out', startAssist });
  assert.equal(blocked.job.state, 'blocked');
  await assert.rejects(blocked.to.assist(blocked.job.id), { status: 409 });
  const paused = await job('2', { ws: 'wF2D', free: () => 1, startAssist });
  assert.equal(paused.job.state, 'paused');
  await assert.rejects(paused.to.assist(paused.job.id), { status: 409 });
  assert.deepEqual(started, []);

  // The brief: the job, the step, the error redacted, the repo path; and what it may not do.
  const failed = { ...blocked.job, state: 'failed', step: 'restore', root: '/home/box/code/app', problem: { code: 'internal', message: `Putting back the branches failed: token ghp_${'a1B2'.repeat(9)} rejected`, command: null } } as MigrationJob;
  const brief = assistBrief(failed);
  for (const has of [failed.id, '"restore"', '/home/box/code/app', 'do not sign in', 'Do not answer or approve', 'Do not push', 'is not read']) assert.ok(brief.includes(has), has);
  assert.ok(!brief.includes('ghp_a1B2'));
  assert.ok(!/manifest|receipt|exportId/.test(brief));
});
