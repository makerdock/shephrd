import './test-data-dir.ts';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { test } from 'node:test';
import { db } from '../store/db.ts';
import { Exports, expectedReceipt } from './exports.ts';
import { startWithHandoff } from './handoff.ts';
import { derivedId } from './ids.ts';
import { worktreePath } from './git-restore.ts';
import { Jobs } from './jobs.ts';
import { cloneTo, commit, destHost, fingerprint, machine, messySource, moveAll, remoteRepo, rows, scan, sh, sourceHost, write } from './test-fixtures.ts';

const closedOf = (ws: string) => (db.prepare(`SELECT json FROM closed_sessions WHERE workspace_id = ?`).all(ws) as { json: string }[]).map((r) => JSON.parse(r.json) as Record<string, unknown>);

test('everything GitHub lacks arrives, and the source is left exactly as it was', async () => {
  const remote = remoteRepo();
  const [a, b] = [machine(remote, 'a'), machine(remote, 'b')];
  const src = messySource(a);
  const { artifact } = rows('wMA');
  db.prepare(`INSERT INTO artifacts (id, workspace_id, orchestrator_id, updated_at, json) VALUES (?, 'wMA', 'wMA:tA', 1, ?)`).run(artifact, JSON.stringify({ id: artifact, workspaceId: 'wMA' }));
  write(path.join(a.artifactsDir('wMA'), artifact, 'v1/index.html'), '<h1>hi</h1>');
  write(path.join(a.artifactsDir('wMA'), 'art-000000000000', 'stray.html'), 'x');
  write(path.join(a.uploadsDir('wMA'), '0123456789abcdef.txt'), `key ghp_${'a1B2'.repeat(9)}\n`);
  write(path.join(a.uploadsDir('wMA'), 'fedcba9876543210.png'), '\0png');
  fs.symlinkSync('/etc/hosts', path.join(a.uploadsDir('wMA'), 'link.txt'));
  const req = JSON.parse((db.prepare(`SELECT json FROM requests WHERE workspace_id = 'wMA'`).get() as { json: string }).json);
  req.text = `See ${a.uploadsDir('wMA')}/fedcba9876543210.png`;
  db.prepare(`UPDATE requests SET json = ? WHERE id = ?`).run(JSON.stringify(req), req.id);

  const before = fingerprint(a.root, [src.wt, src.detached]);
  const status = sh(a.root, 'status', '--porcelain');
  const live = { orchestratorId: 'wMA:tLive', name: 'Live X', agentKind: 'claude', cwd: src.wt, branch: null, isWorktree: false, requestId: null, kind: null };
  const host = sourceHost(a, { ws: 'wMA', live: [live] });
  const from = new Exports(host);
  const dst = destHost(b, { ws: 'wMB' });
  const to = new Jobs(dst);
  const { e, job, manifest } = await moveAll(from, to, 'wMA');
  assert.equal(job.state, 'done', JSON.stringify(job.problem));
  assert.equal(fingerprint(a.root, [src.wt, src.detached]), before);
  assert.equal(sh(a.root, 'status', '--porcelain'), status);

  // The checkout: the branch, every change, nothing ignored.
  const root = path.join(b.code, 'app');
  assert.equal(job.root, root);
  assert.equal(sh(root, 'symbolic-ref', '--short', 'HEAD'), 'work');
  assert.equal(fs.readFileSync(path.join(root, 'src/unpushed.txt'), 'utf8'), 'unpushed\n');
  assert.equal(fs.readFileSync(path.join(root, 'kept.txt'), 'utf8'), 'two\n');
  assert.equal(fs.readFileSync(path.join(root, 'staged.txt'), 'utf8'), 'staged\n');
  assert.equal(fs.readFileSync(path.join(root, 'new dir/ünïcode file.txt'), 'utf8'), 'untracked\n');
  for (const f of ['gone.txt', 'ignored', 'node_modules']) assert.ok(!fs.existsSync(path.join(root, f)), f);
  assert.equal(sh(root, 'rev-parse', 'pushed-one'), sh(a.root, 'rev-parse', 'pushed-one'));
  const stashes = (r: string) => sh(r, 'log', '-g', '--format=%H %gs', 'refs/stash');
  assert.equal(stashes(root), stashes(a.root));
  assert.equal(sh(root, 'show', 'stash@{1}^3:stash-untracked.txt'), 'u');
  const wt = path.join(b.dataDir, 'worktrees/app/feat-x');
  assert.equal(fs.readFileSync(path.join(wt, 'draft.txt'), 'utf8'), 'draft\n');
  assert.equal(sh(wt, 'symbolic-ref', '--short', 'HEAD'), 'feat/x');
  assert.equal(fs.readFileSync(path.join(b.home, 'elsewhere/app-d/d.txt'), 'utf8'), 'dirty\n');
  assert.ok(manifest.exclusions.some((x) => /ignored\//.test(x.what)) && manifest.exclusions.some((x) => /node_modules/.test(x.what)));

  // Files, rows, the handoff.
  const art = derivedId(e.exportId, artifact, 'wMB');
  assert.equal(fs.readFileSync(path.join(b.artifactsDir('wMB'), art, 'v1/index.html'), 'utf8'), '<h1>hi</h1>');
  assert.match(fs.readFileSync(path.join(b.uploadsDir('wMB'), '0123456789abcdef.txt'), 'utf8'), /\[redacted\]/);
  assert.ok(!fs.existsSync(path.join(b.uploadsDir('wMB'), 'link.txt')));
  for (const why of [/redacted/, /no record/, /link/]) assert.ok(manifest.exclusions.some((x) => why.test(x.reason)), String(why));
  const got = JSON.parse((db.prepare(`SELECT json FROM requests WHERE workspace_id = 'wMB'`).get() as { json: string }).json);
  assert.equal(got.text, `See ${b.uploadsDir('wMB')}/fedcba9876543210.png`);
  const closed = closedOf('wMB').find((c) => c.name === 'Live X')!;
  assert.equal(closed.agentSessionId, null);
  assert.equal(closed.cwd, wt);
  assert.equal(closed.branch, 'feat/x');
  const starts: string[][] = [];
  const cs = { id: String(closed.id), agentKind: 'claude', agentSessionId: null, workspaceId: 'wMB' };
  await assert.rejects(startWithHandoff(cs, 'p', async () => { throw new Error('no shell'); }));
  for (let i = 0; i < 2; i++) await startWithHandoff(cs, 'p', async (x) => void starts.push(x));
  const file = /Read (\S+) and/.exec(starts[0]![0]!)![1]!;
  const text = fs.readFileSync(file, 'utf8');
  assert.match(text, /Live X[\s\S]*settled[\s\S]*Ship\? → yes/);
  assert.ok(!text.includes('ghp_a1B2') && !text.includes(a.home) && text.includes(b.home));
  assert.deepEqual(starts[1], []); // sent once
  assert.equal(dst.playbook.length, 1);

  // The receipt.
  assert.deepEqual({ ...expectedReceipt(manifest) }, { counts: job.receipt!.counts, blobs: job.receipt!.blobs, heads: job.receipt!.heads });
  const no = (over: object, why: RegExp) => assert.rejects(from.receive(e.exportId, { ...job.receipt!, ...over }), why);
  await no({ manifestSha256: 'f'.repeat(64) }, /another scan of this project/);
  await no({ counts: { ...job.receipt!.counts, requests: 99 } }, /records/);
  await no({ blobs: 0 }, /files/);
  for (const k of ['work', 'stash@{0}', 'wip@{0}']) await no({ heads: { ...job.receipt!.heads, [k]: '0'.repeat(40) } }, /branches, stashes/);
  await no({ destination: { serverId: 'src-server', name: 'x' } }, /same machine/);
  write(path.join(a.root, 'kept.txt'), 'edited after\n');
  await no({}, /changed since it was scanned/);
  write(path.join(a.root, 'kept.txt'), 'two\n');
  assert.equal((await from.recheck(e.exportId)).state, 'ready');
  assert.equal((await from.receive(e.exportId, job.receipt)).state, 'moved');
  assert.ok(host.archived.includes('wMA:tOld'));
  write(path.join(a.root, 'kept.txt'), 'later\n');
  assert.equal((await from.receive(e.exportId, job.receipt)).state, 'moved'); // the same receipt again
  assert.throws(() => from.remove(e.exportId), /has moved/);
  assert.equal(from.start(['wMA'])[0]!.exportId, e.exportId);
  // And it is never imported twice.
  await assert.rejects(to.cancel(job.id), /already on this machine/);
});

test('a checkout that is already here is reused and nothing in it changes', async () => {
  const remote = remoteRepo();
  const [a, b] = [machine(remote, 'a'), machine(remote, 'b')];
  const src = messySource(a);
  rows('wRA');
  db.prepare(`INSERT INTO closed_sessions (id, workspace_id, closed_at, json) VALUES ('cs_reuse01', 'wRA', 1, ?)`).run(JSON.stringify({ id: 'cs_reuse01', workspaceId: 'wRA', orchestratorId: 'wRA:tC', name: 'X', agentKind: 'claude', agentSessionId: 's', cwd: src.wt, branch: 'feat/x', isWorktree: true, kept: [] }));
  // The destination has its own feat/x, in its own worktree at the same place, and its own dirty main.
  cloneTo(b);
  const own = path.join(b.dataDir, 'worktrees/app/feat-x');
  sh(b.root, 'worktree', 'add', '-q', '-b', 'feat/x', own, 'main');
  commit(own, 'theirs.txt', 'theirs\n');
  write(path.join(own, 'theirs-draft.txt'), 'd\n');
  write(path.join(b.root, 'kept.txt'), 'theirs\n');
  sh(b.root, 'stash', 'push', '-q', '-m', 'theirs');
  write(path.join(b.root, 'kept.txt'), 'theirs again\n');
  const state = () => [sh(b.root, 'status', '--porcelain'), sh(b.root, 'rev-parse', 'HEAD', 'main'), sh(own, 'status', '--porcelain'), sh(own, 'rev-parse', 'feat/x'), fs.readFileSync(path.join(b.root, 'kept.txt'), 'utf8')].join('|');
  const before = state();
  const from = new Exports(sourceHost(a, { ws: 'wRA' }));
  const to = new Jobs(destHost(b, { ws: 'wRB', candidates: () => [b.root] }));
  const { job } = await moveAll(from, to, 'wRA');
  assert.equal(job.state, 'done', JSON.stringify(job.problem));
  assert.equal(state(), before);
  assert.equal(job.root, b.root);
  assert.deepEqual(job.renamedBranches.filter((r) => r.from === 'feat/x'), [{ from: 'feat/x', to: 'migrated/feat/x' }]);
  assert.equal(sh(b.root, 'rev-parse', 'migrated/feat/x'), sh(a.root, 'rev-parse', 'feat/x'));
  assert.equal(sh(b.root, 'show', 'migrated/wip/feat/x:draft.txt'), 'draft');
  assert.equal(sh(b.root, 'show', 'migrated/wip/work:kept.txt'), 'two');
  assert.match(sh(b.root, 'stash', 'list'), /theirs/);
  // Its Session opens on the renamed branch, in a folder of its own.
  const closed = closedOf('wRB').find((c) => c.name === 'X')!;
  assert.equal(closed.branch, 'migrated/feat/x');
  assert.ok(closed.cwd !== own && !fs.existsSync(String(closed.cwd)));
  assert.equal((await from.receive(job.exportId, job.receipt)).state, 'moved');
});

test('two source Workspaces of one repo land in one checkout; the second keeps the first playbook', async () => {
  const remote = remoteRepo();
  const [a, a2, b] = [machine(remote, 'a'), machine(remote, 'a2'), machine(remote, 'b')];
  cloneTo(a);
  cloneTo(a2);
  commit(a.root, 'one.txt', '1\n');
  commit(a2.root, 'two.txt', '2\n');
  rows('wTA');
  rows('wTB');
  const to = new Jobs(destHost(b, { ws: 'wTD' }));
  const one = await moveAll(new Exports(sourceHost(a, { ws: 'wTA' })), to, 'wTA');
  assert.equal(one.job.state, 'done', JSON.stringify(one.job.problem));
  const two = await moveAll(new Exports(sourceHost(a2, { ws: 'wTB', serverId: 'src2' })), to, 'wTB');
  assert.equal(two.job.state, 'done', JSON.stringify(two.job.problem));
  assert.equal(two.job.root, one.job.root);
  assert.deepEqual(two.job.renamedBranches, [{ from: 'main', to: 'migrated/main' }]);
  assert.equal((db.prepare(`SELECT count(*) AS n FROM requests WHERE workspace_id = 'wTD'`).get() as { n: number }).n, 2);
});

test('a worktree lands only where a worktree may be', () => {
  const m = machine('', 'p');
  const at = (p: string) => worktreePath(p, m.placesOf(m.root));
  assert.equal(at('{{shephrd:home}}/.herdr/worktrees/app/x'), path.join(m.home, '.herdr/worktrees/app/x'));
  assert.equal(at('{{shephrd:worktrees}}/x'), path.join(m.dataDir, 'worktrees/app/x'));
  for (const p of ['{{shephrd:home}}/.ssh', '{{shephrd:home}}/.claude/worktrees', '{{shephrd:home}}/Library/LaunchAgents', '{{shephrd:home}}/../x', '/etc/x', '{{shephrd:other}}/x']) assert.equal(at(p), null, p);
  const out = path.join(m.home, '..', 'outside');
  fs.mkdirSync(out);
  fs.symlinkSync(out, path.join(m.home, 'link'));
  assert.equal(at('{{shephrd:home}}/link/x'), null);
});

test('a project with nothing unpushed moves with no bundle; a commit GitHub dropped still moves', async () => {
  const remote = remoteRepo();
  const [a, b] = [machine(remote, 'a'), machine(remote, 'b')];
  cloneTo(a);
  rows('wNA');
  const from = new Exports(sourceHost(a, { ws: 'wNA' }));
  const { job, manifest } = await moveAll(from, new Jobs(destHost(b, { ws: 'wNB' })), 'wNA');
  assert.equal(job.state, 'done', JSON.stringify(job.problem));
  assert.equal(manifest.git.bundleSha256, null);

  const c = machine(remote, 'c');
  cloneTo(c);
  sh(c.root, 'checkout', '-q', '-b', 'dropped');
  const head = commit(c.root, 'dropped.txt', 'x\n');
  sh(c.root, 'push', '-q', 'origin', 'dropped');
  sh(remote, 'update-ref', '-d', 'refs/heads/dropped'); // refs/remotes/origin/dropped is stale now
  rows('wNC');
  const d = machine(remote, 'd');
  const out = await moveAll(new Exports(sourceHost(c, { ws: 'wNC', serverId: 's3' })), new Jobs(destHost(d, { ws: 'wND' })), 'wNC');
  assert.equal(out.job.state, 'done', JSON.stringify(out.job.problem));
  assert.equal(sh(path.join(d.code, 'app'), 'rev-parse', 'dropped'), head);
});

test('a project moves to a machine that lacks newer commits the source never fetched', async () => {
  const remote = remoteRepo();
  const [a, b, other] = [machine(remote, 'a'), machine(remote, 'b'), machine(remote, 'o')];
  cloneTo(a);
  cloneTo(other);
  commit(other.root, 'newer.txt', 'n\n');
  sh(other.root, 'push', '-q', 'origin', 'main');
  rows('wFA');
  const { job, manifest } = await moveAll(new Exports(sourceHost(a, { ws: 'wFA' })), new Jobs(destHost(b, { ws: 'wFB' })), 'wFA');
  assert.equal(job.state, 'done', JSON.stringify(job.problem));
  assert.equal(manifest.git.bundleSha256, null); // GitHub has the old main too
  assert.equal(sh(job.root!, 'rev-parse', 'main'), sh(a.root, 'rev-parse', 'main')); // the fresh clone's own main
  assert.equal(sh(job.root!, 'symbolic-ref', '--short', 'HEAD'), 'main');
});

test('each blocker is reported with its paths, and clears', async () => {
  const remote = remoteRepo();
  const a = machine(remote, 'a');
  cloneTo(a);
  rows('wBA');
  let busy: string[] = [];
  const from = new Exports(sourceHost(a, { ws: 'wBA', busy: () => busy }));
  const ids = new Set<string>();
  const kinds = async (undo: () => void) => {
    const e = await scan(from, 'wBA');
    assert.ok(!ids.has(e.exportId)); // scanned again under a new id
    ids.add(e.exportId);
    undo();
    return e.blockers.map((b) => `${b.kind}:${b.paths.join(',')}`);
  };
  busy = ['Session'];
  assert.deepEqual(await kinds(() => (busy = [])), ['agent-working:']);
  write(path.join(a.root, '.env'), 'A=1\n');
  assert.deepEqual(await kinds(() => fs.rmSync(path.join(a.root, '.env'))), ['credential-file:.env']);
  write(path.join(a.root, 'notes.txt'), `my key ghp_${'a1B2'.repeat(9)}\n`);
  sh(a.root, 'stash', 'push', '-q', '-u');
  assert.deepEqual(await kinds(() => sh(a.root, 'stash', 'drop', '-q')), ['credential-file:notes.txt']);
  const token = `ghp_${'a1B2'.repeat(9)}`;
  write(path.join(a.root, 'kept.txt'), `one\n${token}\n`);
  assert.deepEqual(await kinds(() => sh(a.root, 'checkout', '-q', 'kept.txt')), ['credential-file:kept.txt']);
  // In a stash's index only, then in an edited file of a stash.
  write(path.join(a.root, 'kept.txt'), `one\n${token}\n`);
  sh(a.root, 'add', 'kept.txt');
  write(path.join(a.root, 'kept.txt'), 'one more\n');
  sh(a.root, 'stash', 'push', '-q');
  assert.deepEqual(await kinds(() => sh(a.root, 'stash', 'drop', '-q')), ['credential-file:kept.txt']);
  // In commits GitHub doesn't have: by content (even when a later commit takes it out), and by name.
  const start = sh(a.root, 'rev-parse', 'HEAD');
  commit(a.root, 'src/a.txt', `a\n${token}\n`);
  commit(a.root, 'src/a.txt', 'a\n');
  assert.deepEqual(await kinds(() => sh(a.root, 'reset', '-q', '--hard', start)), ['credential-file:src/a.txt']);
  commit(a.root, 'deploy/id_rsa', 'x\n');
  sh(a.root, 'mv', 'deploy/id_rsa', 'deploy/plain.txt');
  sh(a.root, 'commit', '-q', '-m', 'rename');
  assert.deepEqual(await kinds(() => sh(a.root, 'reset', '-q', '--hard', start)), ['credential-file:deploy/id_rsa']);
  // A secret GitHub's own version of the file has isn't leaving with this.
  commit(a.root, 'fixture.txt', `${token}\n`);
  sh(a.root, 'push', '-q', 'origin', 'HEAD:main');
  commit(a.root, 'fixture.txt', `${token}\nmore\n`);
  write(path.join(a.root, 'fixture.txt'), `${token}\nmore still\n`);
  assert.deepEqual(await kinds(() => sh(a.root, 'checkout', '-q', 'fixture.txt')), []);
  from.remove(from.list().find((e) => e.workspaceId === 'wBA')!.exportId);
  write(path.join(a.root, 'inner/x'), 'x');
  sh(path.join(a.root, 'inner'), 'init', '-q');
  commit(path.join(a.root, 'inner'), 'x', 'y');
  assert.deepEqual(await kinds(() => fs.rmSync(path.join(a.root, 'inner'), { recursive: true })), ['submodule:inner/']);
  // Mode 0 means nothing to root (a cloud box, a container): the file reads fine there, so only this one case is left out.
  if (process.getuid?.() !== 0) {
    write(path.join(a.root, 'secret'), 'x');
    fs.chmodSync(path.join(a.root, 'secret'), 0);
    assert.deepEqual(await kinds(() => fs.rmSync(path.join(a.root, 'secret'), { force: true })), ['unreadable:secret']);
  }
  sh(a.root, 'checkout', '-q', '-b', 'side');
  commit(a.root, 'kept.txt', 'side\n');
  sh(a.root, 'checkout', '-q', 'main');
  commit(a.root, 'kept.txt', 'main\n');
  assert.throws(() => sh(a.root, 'merge', 'side'));
  assert.deepEqual(await kinds(() => sh(a.root, 'merge', '--abort')), ['git-operation:kept.txt']);
  write(path.join(a.root, '.gitattributes'), '*.bin filter=lfs\n');
  write(path.join(a.root, 'big.bin'), `version https://git-lfs.github.com/spec/v1\noid sha256:${'a'.repeat(64)}\nsize 1234\n`);
  assert.deepEqual((await kinds(() => {})).map((k) => k.split(':')[0]), ['lfs', 'lfs']);
  sh(a.root, 'add', '-A');
  sh(a.root, 'commit', '-q', '-m', 'lfs');
  assert.deepEqual(await kinds(() => sh(a.root, 'reset', '-q', '--hard', 'HEAD^')), ['lfs:big.bin']);
  const lib = remoteRepo();
  sh(a.root, '-c', 'protocol.file.allow=always', 'submodule', '--quiet', 'add', lib, 'lib');
  sh(a.root, 'commit', '-q', '-m', 'lib');
  write(path.join(a.root, 'lib/kept.txt'), 'dirty\n');
  assert.deepEqual(await kinds(() => sh(path.join(a.root, 'lib'), 'checkout', '-q', 'kept.txt')), ['submodule:lib']);
  const head = sh(a.root, 'rev-parse', 'HEAD');
  const names = Array.from({ length: 4500 }, (_, i) => `refs/heads/many/${i}`);
  sh(a.root, 'push', '-q', 'origin', 'HEAD:main');
  const packed = fs.readFileSync(path.join(a.root, '.git/packed-refs'), 'utf8');
  fs.writeFileSync(path.join(a.root, '.git/packed-refs'), packed.split('\n').filter((l) => !l.startsWith('#') && l).join('\n') + '\n' + names.sort().map((n) => `${head} ${n}\n`).join(''));
  assert.deepEqual(await kinds(() => fs.writeFileSync(path.join(a.root, '.git/packed-refs'), packed)), ['too-large:']);
  sh(a.root, 'remote', 'set-url', 'origin', '/nowhere/app.git');
  const failed = await scan(from, 'wBA');
  assert.equal(failed.state, 'failed');
  assert.match(failed.error!, /GitHub/);
  sh(a.root, 'remote', 'set-url', 'origin', '/nowhere/else');
  assert.deepEqual(await kinds(() => sh(a.root, 'remote', 'set-url', 'origin', remote)), ['no-remote:']);
  const ok = await scan(from, 'wBA');
  assert.equal(ok.state, 'ready');
  assert.equal(from.start(['wBA'])[0]!.exportId, ok.exportId); // the same unfinished export
  assert.equal(from.list().filter((e) => e.workspaceId === 'wBA').length, 1);
});

test('uncommitted work beside a clean submodule moves', async () => {
  const remote = remoteRepo();
  const [a, b] = [machine(remote, 'a'), machine(remote, 'b')];
  cloneTo(a);
  rows('wSA');
  sh(a.root, '-c', 'protocol.file.allow=always', 'submodule', '--quiet', 'add', remoteRepo(), 'lib');
  sh(a.root, 'commit', '-q', '-m', 'lib');
  write(path.join(a.root, 'kept.txt'), 'edit\n');
  const { job } = await moveAll(new Exports(sourceHost(a, { ws: 'wSA' })), new Jobs(destHost(b, { ws: 'wSB' })), 'wSA');
  assert.equal(job.state, 'done', JSON.stringify(job.problem));
  assert.equal(fs.readFileSync(path.join(job.root!, 'kept.txt'), 'utf8'), 'edit\n');
});

test('edits git was told not to look at still move', async () => {
  const remote = remoteRepo();
  const [a, b] = [machine(remote, 'a'), machine(remote, 'b')];
  cloneTo(a);
  rows('wUA');
  sh(a.root, 'update-index', '--assume-unchanged', 'kept.txt');
  sh(a.root, 'update-index', '--skip-worktree', 'src/a.txt');
  write(path.join(a.root, 'kept.txt'), 'quiet edit\n');
  write(path.join(a.root, 'src/a.txt'), 'skipped edit\n');
  const { job } = await moveAll(new Exports(sourceHost(a, { ws: 'wUA' })), new Jobs(destHost(b, { ws: 'wUB' })), 'wUA');
  assert.equal(job.state, 'done', JSON.stringify(job.problem));
  assert.equal(fs.readFileSync(path.join(job.root!, 'kept.txt'), 'utf8'), 'quiet edit\n');
  assert.equal(fs.readFileSync(path.join(job.root!, 'src/a.txt'), 'utf8'), 'skipped edit\n');
});

test('an export whose project or files changed is refused and scanned again under a new id', async () => {
  const remote = remoteRepo();
  const a = machine(remote, 'a');
  cloneTo(a);
  rows('wEA');
  write(path.join(a.uploadsDir('wEA'), 'aaaaaaaaaaaaaaaa.bin'), '\0one');
  const from = new Exports(sourceHost(a, { ws: 'wEA' }));
  const e = await scan(from, 'wEA');
  const m = JSON.parse((await from.manifestChunk(e.exportId, 0)).toString());
  await assert.rejects(from.manifestChunk(e.exportId, e.manifestBytes), { status: 416 });
  write(path.join(a.uploadsDir('wEA'), 'aaaaaaaaaaaaaaaa.bin'), '\0two!');
  await assert.rejects(from.blobChunk(e.exportId, m.blobs[0].sha256, 0), { status: 409 });
  assert.equal(from.get(e.exportId).state, 'failed');
  const again = await scan(from, 'wEA');
  assert.notEqual(again.exportId, e.exportId);
  assert.equal(again.state, 'ready');
  commit(a.root, 'late.txt', 'late\n');
  const rechecked = await from.recheck(again.exportId);
  assert.equal(rechecked.state, 'failed');
  assert.equal(rechecked.error, 'The project changed since it was scanned. Scan it again.');
  // A scan cut short by a restart starts over.
  const third = new Exports(sourceHost(a, { ws: 'wEA' }));
  const s = third.start(['wEA'])[0]!;
  await third.idle();
  db.prepare(`UPDATE migration_exports SET json = replace(json, '"state":"ready"', '"state":"scanning"') WHERE id = ?`).run(s.exportId);
  const fourth = new Exports(sourceHost(a, { ws: 'wEA' }));
  fourth.resume();
  await fourth.idle();
  assert.equal(fourth.get(s.exportId).state, 'ready');
  assert.equal(fourth.remove(s.exportId).state, 'failed');
  assert.ok(!fs.existsSync(path.join(a.dataDir, 'migration/exports', s.exportId)));
});
