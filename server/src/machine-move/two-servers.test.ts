import './test-data-dir.ts';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { after, before, test } from 'node:test';
import type { MigrationExport, MigrationJob, MigrationReceipt } from '@shephrd/shared';
import { moveOnce, type Check } from '../../scripts/migration-e2e.ts';
import { commit, git, gitState, Machine, pair, Relay, rowKeys, smallProject, write } from '../../scripts/migration-fixture.ts';

/**
 * The fault matrix, part one: rows about what arrives and what the source keeps, between two real server processes
 * (scripts/migration-fixture.ts). The first rows read the one full move of scripts/migration-e2e.ts.
 */

let full: Check[] = [];
let src: Machine;
let dst: Machine;
let stop: () => Promise<void>;

before(async () => {
  full = await moveOnce();
  ({ src, dst, stop } = await pair());
});
after(async () => {
  await stop?.();
});

const fromFullMove = (row: string) => () => {
  const mine = full.filter((c) => c.row === row);
  assert.ok(mine.length, `no checks for ${row}`);
  assert.deepEqual(mine.filter((c) => !c.ok).map((c) => c.what), []);
};
for (const row of ['dirty and unpushed', 'regenerable and ignored', 'accounting', 'remap', 'approvals and schedule', 'handoff', 'secrets', 'isolation']) test(row, fromFullMove(row));

/** Export, job, transfer and run: everything but the receipt. */
async function upToReceipt(ws: string): Promise<{ e: MigrationExport; job: MigrationJob; relay: Relay }> {
  const relay = new Relay(src, dst);
  const e = await relay.exportOf(ws);
  assert.equal(e.state, 'ready', JSON.stringify(e.blockers) + e.error);
  const { job } = await relay.job(e);
  await relay.transfer(e, job.id);
  const done = await relay.run(e, job.id);
  assert.equal(done.state, 'done', JSON.stringify(done.problem));
  return { e, job: done, relay };
}

const exportState = async (id: string) => ((await src.api('GET', `/exports/${id}`)).json as MigrationExport).state;
const archivedItems = async (ws: string) => (await src.sql<{ id: string }>(`SELECT orchestrator_id AS id FROM list_items WHERE workspace_id = ? AND archived_at IS NOT NULL`, ws)).map((r) => r.id).sort();

test('source kept', async () => {
  const p = await smallProject(src, { repo: 'kept', ws: 'wKept', uploads: [10] });
  const { e, job } = await upToReceipt('wKept');
  const git0 = gitState(p.root);
  const rows0 = await rowKeys(src, 'wKept');
  const archived0 = await archivedItems('wKept');
  const r = job.receipt!;
  const refused: [string, Partial<MigrationReceipt>][] = [
    ['another hash', { manifestSha256: 'f'.repeat(64) }],
    ['another export', { exportId: 'e'.repeat(32) }],
    ['fewer rows', { counts: { ...r.counts, requests: (r.counts.requests ?? 1) - 1 } }],
    ['fewer files', { blobs: r.blobs - 1 }],
    ['fewer heads', { heads: Object.fromEntries(Object.entries(r.heads).slice(1)) }],
  ];
  // No receipt at all: nothing happens until one comes.
  assert.equal(await exportState(e.exportId), 'ready');
  for (const [why, over] of refused) {
    const res = await src.api('POST', `/exports/${e.exportId}/receipt`, { ...r, ...over });
    assert.equal(res.status, 409, `${why}: ${res.status} ${res.bytes}`);
    assert.match(res.json.error, /Nothing was archived/);
    assert.equal(await exportState(e.exportId), 'ready', why);
    assert.deepEqual(await archivedItems('wKept'), archived0, why);
  }
  const ok = await src.api('POST', `/exports/${e.exportId}/receipt`, r);
  assert.equal(ok.status, 200);
  assert.equal(ok.json.state, 'moved');
  // Archived means a restorable mark, never a deletion: every row, file, branch, worktree and stash is still there.
  const rows1 = await rowKeys(src, 'wKept');
  assert.deepEqual(rows0.filter((k) => !rows1.includes(k)), []);
  assert.ok((await archivedItems('wKept')).length > archived0.length);
  assert.equal(gitState(p.root), git0);
  assert.ok(fs.existsSync(path.join(src.dataDir, 'uploads', 'wKept', `${'0'.repeat(16)}.bin`)));
});

test('source changed after export', async () => {
  // A new commit after the export is ready: the receipt is refused as stale and nothing is archived.
  const p = await smallProject(src, { repo: 'late', ws: 'wLate' });
  const { e, job } = await upToReceipt('wLate');
  const archived0 = await archivedItems('wLate');
  commit(p.root, 'late.txt', 'late\n');
  const res = await src.api('POST', `/exports/${e.exportId}/receipt`, job.receipt!);
  assert.equal(res.status, 409);
  assert.match(res.json.error, /changed since it was scanned \(the branch work has new commits/);
  assert.equal(await exportState(e.exportId), 'ready');
  assert.deepEqual(await archivedItems('wLate'), archived0);

  // Records only (a new card, a new finished Project), git as it was: the receipt is taken, and archives only what moved.
  await smallProject(src, { repo: 'later', ws: 'wLater' });
  const two = await upToReceipt('wLater');
  const moved = (await src.api('GET', `/exports/${two.e.exportId}`)).json as MigrationExport;
  assert.equal(moved.state, 'ready');
  const late = (await src.call('POST', '/fixture/late', { ws: 'wLater' })).json as { request: string; orchestrator: string };
  const res2 = await src.api('POST', `/exports/${two.e.exportId}/receipt`, two.job.receipt!);
  assert.equal(res2.status, 200);
  assert.equal(res2.json.state, 'moved');
  assert.ok((await archivedItems('wLater')).length > 0);
  // The Project started after the scan stays listed and unarchived; the late card is still there.
  const item = await src.sql<{ archived_at: number | null }>(`SELECT archived_at FROM list_items WHERE orchestrator_id = ?`, late.orchestrator);
  assert.deepEqual(item, [{ archived_at: null }]);
  assert.ok((await rowKeys(src, 'wLater')).includes(`requests:${late.request}`));
});

test('export dropped', async () => {
  // Before it moved: its staging goes, the repo and records stay.
  const p = await smallProject(src, { repo: 'dropped', ws: 'wDrop', uploads: [10] });
  const relay = new Relay(src, dst);
  const e = await relay.exportOf('wDrop');
  const git0 = gitState(p.root);
  const rows0 = await rowKeys(src, 'wDrop');
  const staging = path.join(src.dataDir, 'migration', 'exports', e.exportId);
  assert.ok(fs.existsSync(staging));
  const del = await src.api('DELETE', `/exports/${e.exportId}`);
  assert.equal(del.status, 200);
  assert.equal(del.json.state, 'failed');
  assert.ok(!fs.existsSync(staging));
  assert.equal(gitState(p.root), git0);
  assert.deepEqual(await rowKeys(src, 'wDrop'), rows0);
  assert.ok(fs.existsSync(path.join(src.dataDir, 'uploads', 'wDrop', `${'0'.repeat(16)}.bin`)));
  assert.equal((await src.api('GET', `/exports/${e.exportId}/manifest?offset=0`)).status, 409);

  // After it moved: 409, and the export is kept.
  await smallProject(src, { repo: 'dropped2', ws: 'wDrop2' });
  const { e: moved, job } = await upToReceipt('wDrop2');
  assert.equal((await src.api('POST', `/exports/${moved.exportId}/receipt`, job.receipt!)).status, 200);
  const no = await src.api('DELETE', `/exports/${moved.exportId}`);
  assert.equal(no.status, 409);
  assert.equal(await exportState(moved.exportId), 'moved');
});

test('duplicate identities', async () => {
  // One repo, three spellings in three source Workspaces: one key in the inventory, one checkout on the destination.
  const bare = (await smallProject(src, { owner: 'acme', repo: 'dup', ws: 'wDupA', spelling: 'git@github.com:Acme/Dup.git', folder: 'dup-a' })).bare;
  await smallProject(src, { owner: 'acme', repo: 'dup', ws: 'wDupB', spelling: 'ssh://git@github.com/acme/dup', folder: 'dup-b', bare, branch: 'other' });
  await smallProject(src, { owner: 'acme', repo: 'dup', ws: 'wDupC', spelling: 'https://github.com/ACME/dup/', folder: 'dup-c', bare, branch: 'third' });
  const inv = (await src.api('GET', '/inventory')).json.projects as { workspaceId: string; repo: { key: string } | null }[];
  assert.deepEqual([...new Set(inv.filter((p) => p.workspaceId.startsWith('wDup')).map((p) => p.repo?.key))], ['github.com/acme/dup']);
  const roots = new Set<string>();
  const cloned0 = dst.read().cloned.length;
  for (const ws of ['wDupA', 'wDupB', 'wDupC']) {
    const { job } = await upToReceipt(ws);
    roots.add(job.root!);
  }
  assert.equal(roots.size, 1);
  assert.deepEqual(dst.read().cloned.slice(cloned0), ['https://github.com/acme/dup.git']);
  assert.deepEqual(fs.readdirSync(dst.code).filter((d) => d.startsWith('dup')), ['dup']);
});

test('shared repo', async () => {
  // Two Workspaces of one repo, each with its own unpushed `work`: one checkout, the second's branch renamed, both done.
  const bare = (await smallProject(src, { repo: 'shared', ws: 'wShA', folder: 'shared-a' })).bare;
  const b = await smallProject(src, { repo: 'shared', ws: 'wShB', folder: 'shared-b', bare });
  const one = await upToReceipt('wShA');
  const two = await upToReceipt('wShB');
  assert.equal(two.job.root, one.job.root);
  // Its branch is renamed beside the first one's, and its uncommitted work, which can't go into a checkout that is
  // already set, is the last commit of a branch of its own.
  assert.deepEqual(two.job.renamedBranches, [{ from: 'work', to: 'migrated/work' }, { from: 'work (uncommitted work)', to: 'migrated/wip/work' }]);
  assert.equal(git(two.job.root!, 'show', 'migrated/wip/work:README.md'), 'dirty in wShB');
  assert.equal(git(two.job.root!, 'rev-parse', 'migrated/work'), b.head);
  for (const x of [one, two]) assert.equal((await src.api('POST', `/exports/${x.e.exportId}/receipt`, x.job.receipt!)).json.state, 'moved');
});

test('existing destination work', async () => {
  // The destination already has this repo open, with work of its own on a branch of the same name.
  const p = await smallProject(src, { repo: 'mine', ws: 'wMine' });
  const root = path.join(dst.code, 'mine');
  git(dst.code, 'clone', '-q', p.bare, root);
  git(root, 'remote', 'set-url', 'origin', 'https://github.com/acme/mine.git');
  Machine.viaStub(root);
  git(root, 'checkout', '-q', '-b', 'work');
  commit(root, 'theirs.txt', 'theirs\n');
  write(path.join(root, 'README.md'), 'their stash\n');
  git(root, 'stash', 'push', '-q', '-m', 'theirs');
  write(path.join(root, 'README.md'), 'their edit\n');
  write(path.join(root, 'their-untracked.txt'), 'u\n');
  dst.state({ workspaces: [...dst.read().workspaces, { id: 'wTheirs', name: 'mine', root }], playbook: { ...dst.read().playbook, wTheirs: '## Their rules' } });
  const theirs = () => [
    git(root, 'status', '--porcelain=v2', '--branch', '--untracked-files=all'), git(root, 'rev-parse', 'HEAD'), git(root, 'rev-parse', 'work'), git(root, 'rev-parse', 'main'),
    git(root, 'worktree', 'list', '--porcelain'), fs.readFileSync(path.join(root, 'README.md'), 'utf8'), fs.readFileSync(path.join(root, 'their-untracked.txt'), 'utf8'),
  ].join('\n');
  const before = theirs();
  const stashes0 = git(root, 'stash', 'list', '--format=%H').split('\n');
  const { e, job } = await upToReceipt('wMine');
  assert.equal(job.root, fs.realpathSync(root));
  assert.equal(job.workspaceId, 'wTheirs');
  assert.equal(theirs(), before);
  // Its own stash is still there (the source's are added beside it, never over it).
  assert.deepEqual(stashes0.filter((s) => !git(root, 'stash', 'list', '--format=%H').split('\n').includes(s)), []);
  assert.deepEqual(job.renamedBranches.filter((r) => r.from === 'work'), [{ from: 'work', to: 'migrated/work' }]);
  assert.equal(git(root, 'rev-parse', 'migrated/work'), p.head);
  // The source's dirty README is not applied over the destination's: it is the last commit of a branch of its own.
  assert.equal(git(root, 'show', 'migrated/wip/work:README.md'), 'dirty in wMine');
  assert.equal(dst.read().playbook.wTheirs, '## Their rules');
  assert.equal((await src.api('POST', `/exports/${e.exportId}/receipt`, job.receipt!)).json.state, 'moved');
});

test('folder taken', async () => {
  // code/taken on the destination is another repo, code/taken-2 a plain folder: neither is touched; the clone goes to taken-3.
  await smallProject(src, { repo: 'taken', ws: 'wTaken' });
  const other = path.join(dst.code, 'taken');
  git(dst.code, 'init', '-q', '-b', 'main', other);
  commit(other, 'other.txt', 'another repo\n');
  git(other, 'remote', 'add', 'origin', 'https://github.com/someone/else.git');
  const plain = path.join(dst.code, 'taken-2');
  write(path.join(plain, 'notes.txt'), 'not a repo\n');
  const snap = (dir: string) => fs.readdirSync(dir, { recursive: true }).map(String).sort().map((f) => (fs.statSync(path.join(dir, f)).isFile() ? `${f}:${fs.readFileSync(path.join(dir, f)).toString('base64')}` : f)).join('\n');
  const before = [snap(other), snap(plain)];
  const { job } = await upToReceipt('wTaken');
  assert.equal(job.root, path.join(dst.code, 'taken-3'));
  assert.deepEqual([snap(other), snap(plain)], before);
});

test('dirty and unpushed: an edit that kept the size, in the same second as the last index write', async () => {
  // Fixed while testing: the snapshot read a copy of the index stamped "now", so git took this edit as unchanged; it was
  // left behind, verify passed and the source was archived. Made exact here: the file and the index have the mtime of
  // the file's entry, which is git's "racily clean" case, then the scan comes seconds later.
  const p = await smallProject(src, { repo: 'racy', ws: 'wRacy' });
  git(p.root, 'checkout', '--', 'README.md');
  const readme = path.join(p.root, 'README.md');
  const was = fs.readFileSync(readme, 'utf8');
  const at = fs.statSync(readme).mtime;
  fs.writeFileSync(readme, 'x'.repeat(was.length - 1) + '\n');
  fs.utimesSync(readme, at, at);
  fs.utimesSync(path.join(p.root, '.git', 'index'), at, at);
  await new Promise((r) => setTimeout(r, 1500));
  const relay = new Relay(src, dst);
  const e = await relay.exportOf('wRacy');
  const m = JSON.parse((await relay.fetchAll(`/exports/${e.exportId}/manifest`, e.manifestBytes)).toString());
  assert.ok(m.git.worktrees[0].tree, 'the edit is in the snapshot');
  // The recheck no longer finds a "changed" checkout that did not change.
  for (let i = 0; i < 2; i++) assert.equal(((await src.api('POST', `/exports/${e.exportId}/recheck`, {})).json as MigrationExport).state, 'ready');
  const archived0 = await archivedItems('wRacy');
  const { job } = await relay.job(e);
  await relay.transfer(e, job.id);
  const done = await relay.run(e, job.id);
  assert.equal(done.state, 'done', JSON.stringify(done.problem));
  assert.equal(fs.readFileSync(path.join(done.root!, 'README.md'), 'utf8'), 'x'.repeat(was.length - 1) + '\n');
  assert.equal(done.receipt!.heads['wip@{0}'], m.git.worktrees[0].tree);
  // Nothing is archived before the receipt; the receipt is taken.
  assert.deepEqual(await archivedItems('wRacy'), archived0);
  assert.equal((await relay.receipt(e, done)).json.state, 'moved');
});

test('the receipt names the destination server, which is where the phones re-pair', async () => {
  // The Mac's "Re-pair phones on <target>" asks that server (not the source) for a phone pairing: its id is the receipt's.
  await smallProject(src, { repo: 'phones', ws: 'wPhones', uploads: [] });
  const { job } = await upToReceipt('wPhones');
  assert.equal(job.receipt!.destination.serverId, 'dst-server-id');
  assert.notEqual(job.receipt!.destination.serverId, 'src-server-id');
});
