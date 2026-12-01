import './test-data-dir.ts';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { test } from 'node:test';
import type { MigrationStep, RequestRecord } from '@shephrd/shared';
import { db } from '../store/db.ts';
import { retarget } from '../workspace-agent/card-targets.ts';
import { decisionItem, pendingChat } from '../workspace-agent/chat-cards.ts';
import { assistArgs, assistSettings } from './assist.ts';
import { Exports } from './exports.ts';
import { assistBrief, Jobs, STEPS } from './jobs.ts';
import { commit, destHost, localClone, machine, messySource, moveAll, relay, remoteRepo, requestOf, rows, scan, sh, sourceHost, write, type DestOptions } from './test-fixtures.ts';

const count = (t: string, ws: string) => Number((db.prepare(`SELECT count(*) AS n FROM ${t} WHERE workspace_id = ?`).get(ws) as { n: number }).n);
const until = async (f: () => boolean) => {
  for (let i = 0; i < 2000 && !f(); i++) await new Promise((r) => setTimeout(r, 5));
  assert.ok(f());
};
/** The stored job, edited as a server that stopped at that moment would have left it. */
const edit = (id: string, fn: (s: { wire: Record<string, unknown>; restore: { worktrees: Record<string, { state: string }> } }) => void) => {
  const s = JSON.parse((db.prepare(`SELECT json FROM migration_jobs WHERE id = ?`).get(id) as { json: string }).json);
  fn(s);
  db.prepare(`UPDATE migration_jobs SET json = ? WHERE id = ?`).run(JSON.stringify(s), id);
};

/** A source with one unpushed commit, a dirty worktree and one upload, scanned; and a destination with no checkout. */
async function pair(n: string, o: Partial<DestOptions> = {}) {
  const remote = remoteRepo();
  const [a, b] = [machine(remote, 'a'), machine(remote, 'b')];
  messySource(a);
  const [src, dst] = [`w${n}S`, `w${n}D`];
  rows(src);
  write(path.join(a.uploadsDir(src), 'aaaaaaaaaaaaaaaa.png'), '\0one');
  const from = new Exports(sourceHost(a, { ws: src, serverId: `src-${n}`, live: [{ orchestratorId: `${src}:tLive`, name: 'Live', agentKind: 'claude', cwd: a.root, branch: null, isWorktree: false, requestId: null, kind: null }] }));
  const host = destHost(b, { ws: dst, ...o });
  return { remote, a, b, src, dst, from, host };
}
async function ready(p: Awaited<ReturnType<typeof pair>>, to: Jobs) {
  const e = await scan(p.from, p.src);
  assert.equal(e.state, 'ready', JSON.stringify(e.blockers) + e.error);
  const job = await to.create(requestOf(e));
  return { e, job, m: await relay(p.from, to, e.exportId, job.id) };
}

test('the same request is the same job; a different manifest for it is refused; start waits for every byte', async () => {
  const p = await pair('A');
  const to = new Jobs(p.host);
  const e = await scan(p.from, p.src);
  const job = await to.create(requestOf(e));
  assert.equal(job.state, 'waiting');
  assert.equal((await to.create(requestOf(e))).id, job.id);
  await assert.rejects(to.create({ ...requestOf(e), manifestSha256: 'a'.repeat(64) }), { status: 409 });
  await assert.rejects(to.create({ ...requestOf(e), repo: { key: 'github.com/a/b', owner: 'a', repo: 'x' } }), { status: 400 });
  await assert.rejects(to.start(job.id), /haven’t arrived/);
  const m = await relay(p.from, to, e.exportId, job.id);
  assert.equal(to.get(job.id).blobsStored.length, new Set(m.blobs.map((b) => b.sha256)).size);
  await to.start(job.id);
  await to.start(job.id);
  await to.idle();
  assert.equal(to.get(job.id).state, 'done');
  assert.equal((await to.retry(job.id)).state, 'done');
  assert.deepEqual(to.get(job.id).done, STEPS);
});

test('a transfer goes on after a restart from what is on disk', async () => {
  const p = await pair('B');
  const e = await scan(p.from, p.src);
  const job = await new Jobs(p.host).create(requestOf(e));
  const bytes = await p.from.manifestChunk(e.exportId, 0);
  const one = new Jobs(p.host);
  await one.putManifest(job.id, 0, bytes.subarray(0, 100));
  await one.pause(job.id);
  await assert.rejects(one.putManifest(job.id, 100, bytes.subarray(100)), { status: 409 });
  const two = new Jobs(p.host);
  two.resume();
  assert.equal(two.get(job.id).state, 'paused');
  assert.equal((await two.retry(job.id)).state, 'waiting');
  await assert.rejects(two.putManifest(job.id, 0, bytes), { status: 409, upload: { stored: 100, complete: false } });
  assert.deepEqual(await two.putManifest(job.id, 100, bytes.subarray(100)), { stored: bytes.length, complete: true });
  const blob = JSON.parse(bytes.toString()).blobs[0];
  await two.putBlob(job.id, blob.sha256, 0, await p.from.blobChunk(e.exportId, blob.sha256, 0));
  // The file landed, the list of files didn't.
  edit(job.id, (s) => (s.wire.blobsStored = []));
  const three = new Jobs(p.host);
  three.resume();
  assert.deepEqual(three.get(job.id).blobsStored, [blob.sha256]);
});

test('short of disk pauses, before and during, and goes on once there is room', async () => {
  let free = 0;
  const p = await pair('C', { free: () => free });
  const to = new Jobs(p.host);
  const e = await scan(p.from, p.src);
  const job = await to.create(requestOf(e));
  assert.deepEqual([job.state, job.step, job.problem?.code], ['paused', 'preflight', 'disk']);
  assert.equal((await to.retry(job.id)).state, 'paused');
  free = 1e12;
  assert.equal((await to.retry(job.id)).state, 'waiting');
  await relay(p.from, to, e.exportId, job.id);
  free = 5;
  await to.start(job.id);
  await to.idle();
  assert.deepEqual([to.get(job.id).state, to.get(job.id).step, to.get(job.id).problem?.code], ['paused', 'clone', 'disk']);
  free = 1e12;
  await to.retry(job.id);
  await to.idle();
  assert.equal(to.get(job.id).state, 'done');
});

test('no GitHub login blocks with the command; signing in goes on', async () => {
  let login: 'signed-in' | 'signed-out' | 'no-gh' = 'signed-out';
  const p = await pair('D', { login: async () => login });
  const to = new Jobs(p.host);
  const { job } = await ready(p, to);
  await to.start(job.id);
  await to.idle();
  assert.deepEqual([to.get(job.id).state, to.get(job.id).problem?.code, to.get(job.id).problem?.command], ['blocked', 'auth', 'gh auth login']);
  assert.ok(!fs.existsSync(path.join(p.b.code, 'app')));
  login = 'signed-in';
  await to.retry(job.id);
  await to.idle();
  assert.equal(to.get(job.id).state, 'done');
});

test('a server that stops at any step goes on from it, to the same end', async () => {
  let fail = true;
  const p = await pair('E');
  const add = p.host.addPlaybook;
  p.host.addPlaybook = (w, t) => {
    if (fail) throw new Error('stopped');
    return add(w, t);
  };
  const to = new Jobs(p.host);
  const { job } = await ready(p, to);
  await to.start(job.id);
  await to.idle();
  // A failed import leaves nothing.
  assert.deepEqual([to.get(job.id).state, to.get(job.id).step], ['failed', 'import']);
  for (const t of ['requests', 'closed_sessions', 'migration_imports']) assert.equal(count(t, p.dst), 0);
  assert.equal(db.prepare(`SELECT 1 FROM migration_handoffs WHERE export_id = ?`).get(job.exportId), undefined);
  fail = false;
  const dir = path.join(p.b.dataDir, 'migration/jobs', job.id);
  const copy = `${dir}-copy`;
  fs.cpSync(dir, copy, { recursive: true });
  await to.retry(job.id);
  await to.idle();
  const first = to.get(job.id);
  assert.equal(first.state, 'done', JSON.stringify(first.problem));
  const root = path.join(p.b.code, 'app');
  const look = () => JSON.stringify([sh(root, 'for-each-ref'), sh(root, 'stash', 'list'), sh(root, 'status', '--porcelain'), sh(root, 'worktree', 'list'), count('requests', p.dst), count('closed_sessions', p.dst)]);
  const end = look();
  for (const step of STEPS.slice(2) as MigrationStep[]) {
    fs.rmSync(dir, { recursive: true });
    fs.cpSync(copy, dir, { recursive: true });
    edit(job.id, (s) => Object.assign(s.wire, { state: 'running', step, done: STEPS.slice(0, STEPS.indexOf(step)), receipt: null }));
    const again = new Jobs(p.host);
    again.resume();
    await again.idle();
    assert.equal(again.get(job.id).state, 'done', `${step}: ${JSON.stringify(again.get(job.id).problem)}`);
    assert.deepEqual({ ...again.get(job.id).receipt, verifiedAt: 0 }, { ...first.receipt, verifiedAt: 0 });
    assert.equal(look(), end, step);
  }
  // Stopped half way through setting the checkout and a worktree: set again, and what someone typed there is kept.
  const wt = path.join(p.b.dataDir, 'worktrees/app/feat-x');
  fs.rmSync(path.join(wt, 'draft.txt'));
  write(path.join(root, 'kept.txt'), 'typed in between\n');
  fs.rmSync(dir, { recursive: true });
  fs.cpSync(copy, dir, { recursive: true });
  edit(job.id, (s) => {
    Object.assign(s.wire, { state: 'running', step: 'restore', done: STEPS.slice(0, 3), receipt: null });
    for (const w of Object.values(s.restore.worktrees)) w.state = 'setting';
  });
  const again = new Jobs(p.host);
  again.resume();
  await again.idle();
  assert.equal(again.get(job.id).state, 'done', JSON.stringify(again.get(job.id).problem));
  assert.equal(fs.readFileSync(path.join(wt, 'draft.txt'), 'utf8'), 'draft\n');
  assert.equal(fs.readFileSync(path.join(root, 'kept.txt'), 'utf8'), 'two\n');
  const kept = sh(root, 'for-each-ref', '--format=%(refname)', `refs/shephrd-move/${job.exportId}/before/0-*`);
  assert.equal(sh(root, 'show', `${kept}:kept.txt`), 'typed in between');
});

test('a clone cut short by a restart is made again in the same folder, and nobody else’s folder is touched', async () => {
  const p = await pair('F');
  // Somebody's folder of the same name: not a checkout of this repo.
  write(path.join(p.b.code, 'app/mine.txt'), 'mine');
  let hang = true;
  const real = localClone(p.b);
  const host = destHost(p.b, { ws: p.dst, clone: async (url, parent, opts, signal, made) => {
    if (!hang) return real(url, parent, opts, signal, made);
    const dir = path.join(parent, opts.folder!);
    fs.mkdirSync(dir);
    made();
    sh(dir, 'init', '-q', '.');
    sh(dir, 'remote', 'add', 'origin', p.remote);
    write(path.join(dir, 'half.txt'), 'half');
    return new Promise(() => {});
  } });
  const one = new Jobs(host);
  const { job } = await ready(p, one);
  await one.start(job.id);
  const half = path.join(p.b.code, 'app-2', 'half.txt');
  await until(() => fs.existsSync(half));
  assert.equal(one.get(job.id).state, 'running');
  hang = false;
  const two = new Jobs(host);
  two.resume();
  await two.idle();
  assert.equal(two.get(job.id).state, 'done', JSON.stringify(two.get(job.id).problem));
  assert.equal(two.get(job.id).root, path.join(p.b.code, 'app-2'));
  assert.ok(!fs.existsSync(half));
  assert.equal(fs.readFileSync(path.join(p.b.code, 'app/mine.txt'), 'utf8'), 'mine');
});

test('a folder the user put where a half clone was is never taken for it', async () => {
  const p = await pair('P');
  const real = localClone(p.b);
  let hang = true;
  const host = destHost(p.b, { ws: p.dst, clone: async (url, parent, opts, signal, made) => {
    if (!hang) return real(url, parent, opts, signal, made);
    const dir = path.join(parent, opts.folder!);
    fs.mkdirSync(dir);
    made();
    sh(dir, 'init', '-q', '.');
    return new Promise(() => {});
  } });
  const one = new Jobs(host);
  const { job } = await ready(p, one);
  await one.start(job.id);
  const app = path.join(p.b.code, 'app');
  await until(() => fs.existsSync(path.join(app, '.git/HEAD')));
  // The user moves it away and starts a clone of their own there, not finished either.
  fs.renameSync(app, `${app}-old`);
  fs.mkdirSync(app);
  sh(app, 'init', '-q', '.');
  sh(app, 'remote', 'add', 'origin', p.remote);
  write(path.join(app, 'mine.txt'), 'mine');
  hang = false;
  const two = new Jobs(host);
  two.resume();
  await two.idle();
  assert.equal(two.get(job.id).state, 'done', JSON.stringify(two.get(job.id).problem));
  assert.notEqual(two.get(job.id).root, app);
  assert.equal(fs.readFileSync(path.join(app, 'mine.txt'), 'utf8'), 'mine');
});

test('cancel before the import takes the staging and placed files, and nothing else', async () => {
  const p = await pair('G');
  p.host.addPlaybook = () => { throw new Error('stop here'); };
  const to = new Jobs(p.host);
  const { job } = await ready(p, to);
  await to.start(job.id);
  await to.idle();
  const upload = path.join(p.b.uploadsDir(p.dst), 'aaaaaaaaaaaaaaaa.png');
  assert.ok(fs.existsSync(upload));
  write(path.join(p.b.uploadsDir(p.dst), 'bbbbbbbbbbbbbbbb.png'), 'theirs');
  assert.equal((await to.cancel(job.id)).state, 'cancelled');
  assert.ok(!fs.existsSync(upload) && fs.existsSync(path.join(p.b.uploadsDir(p.dst), 'bbbbbbbbbbbbbbbb.png')));
  assert.ok(!fs.existsSync(path.join(p.b.dataDir, 'migration/jobs', job.id)));
  assert.equal(sh(path.join(p.b.code, 'app'), 'rev-parse', 'work'), sh(p.a.root, 'rev-parse', 'work'));
  assert.equal(count('requests', p.dst), 0);
  // And it can start over.
  p.host.addPlaybook = () => true;
  assert.equal((await to.retry(job.id)).state, 'waiting');
  await relay(p.from, to, job.exportId, job.id);
  await to.start(job.id);
  await to.idle();
  assert.equal(to.get(job.id).state, 'done', JSON.stringify(to.get(job.id).problem));
  await assert.rejects(to.cancel(job.id), { status: 409 });
});

test('cancel during a clone stops it', async () => {
  const p = await pair('H', { clone: (_u, _p, _o, signal) => new Promise((_r, no) => signal.addEventListener('abort', () => no(new Error('aborted')))) });
  const to = new Jobs(p.host);
  const { job } = await ready(p, to);
  await to.start(job.id);
  await until(() => to.get(job.id).step === 'clone');
  assert.equal((await to.cancel(job.id)).state, 'cancelled');
  assert.equal((await to.cancel(job.id)).state, 'cancelled');
});

test('its own project, and one already moved here, are blocked before anything is written', async () => {
  const p = await pair('I');
  const same = new Jobs(destHost(p.b, { ws: p.dst, serverId: 'src-I' }));
  const { job } = await ready(p, same);
  assert.deepEqual([same.get(job.id).state, same.get(job.id).problem?.code], ['blocked', 'conflict']);
  assert.deepEqual(fs.readdirSync(p.b.code), []);
  assert.equal((await same.retry(job.id)).state, 'blocked');

  const q = await pair('J');
  const to = new Jobs(q.host);
  const first = await moveAll(q.from, to, q.src);
  assert.equal(first.job.state, 'done');
  const before = count('requests', q.dst);
  commit(q.a.root, 'more.txt', 'm\n');
  assert.equal((await q.from.recheck(first.e.exportId)).state, 'failed');
  const second = await moveAll(q.from, to, q.src);
  assert.deepEqual([second.job.state, second.job.problem?.code], ['blocked', 'conflict']);
  assert.equal(count('requests', q.dst), before);
});

test('a placed file never replaces another, and never follows a link', async () => {
  const p = await pair('K');
  const file = path.join(p.b.uploadsDir(p.dst), 'aaaaaaaaaaaaaaaa.png');
  write(file, 'something else');
  const to = new Jobs(p.host);
  const { job } = await ready(p, to);
  await to.start(job.id);
  await to.idle();
  assert.deepEqual([to.get(job.id).state, to.get(job.id).problem?.code], ['blocked', 'conflict']);
  assert.equal(fs.readFileSync(file, 'utf8'), 'something else');
  fs.rmSync(file);
  const outside = path.join(p.b.home, 'outside.png');
  fs.symlinkSync(outside, file);
  await to.retry(job.id);
  await to.idle();
  assert.equal(to.get(job.id).state, 'blocked');
  assert.ok(!fs.existsSync(outside));
  fs.rmSync(file);
  await to.retry(job.id);
  await to.idle();
  assert.equal(to.get(job.id).state, 'done', JSON.stringify(to.get(job.id).problem));
});

test('a base commit GitHub lost after the scan fails with nothing written', async () => {
  const p = await pair('L');
  sh(p.a.root, 'checkout', '-q', '-f', '-b', 'base');
  commit(p.a.root, 'base.txt', 'b\n');
  sh(p.a.root, 'push', '-q', 'origin', 'base');
  commit(p.a.root, 'top.txt', 't\n');
  const to = new Jobs(p.host);
  const { job } = await ready(p, to);
  sh(p.remote, 'update-ref', '-d', 'refs/heads/base');
  sh(p.remote, 'gc', '-q', '--prune=now');
  await to.start(job.id);
  await to.idle();
  assert.deepEqual([to.get(job.id).state, to.get(job.id).step, to.get(job.id).problem?.code], ['failed', 'restore', 'verify']);
  assert.match(to.get(job.id).problem!.message, /Scan it again/);
  assert.deepEqual(sh(path.join(p.b.code, 'app'), 'for-each-ref', '--format=%(refname)', 'refs/heads', 'refs/shephrd-move', 'refs/stash').split('\n'), ['refs/heads/main']);
});

test('tampering with anything that moved fails verification', async () => {
  const p = await pair('M');
  db.prepare(`INSERT INTO requests (id, workspace_id, updated_at, json) VALUES ('req_own', ?, 1, '{"id":"req_own"}')`).run(p.dst); // the Workspace's own row
  const to = new Jobs(p.host);
  const add = p.host.addPlaybook;
  let fail = true;
  p.host.addPlaybook = (w, t) => {
    if (fail) throw new Error('x');
    return add(w, t);
  };
  const { job } = await ready(p, to);
  await to.start(job.id);
  await to.idle();
  fail = false;
  const dir = path.join(p.b.dataDir, 'migration/jobs', job.id);
  fs.cpSync(dir, `${dir}-copy`, { recursive: true });
  await to.retry(job.id);
  await to.idle();
  assert.equal(to.get(job.id).state, 'done', JSON.stringify(to.get(job.id).problem));
  const root = path.join(p.b.code, 'app');
  const check = async (why: RegExp) => {
    edit(job.id, (s) => Object.assign(s.wire, { state: 'running', step: 'verify', done: STEPS.slice(0, 5), receipt: null }));
    const again = new Jobs(p.host);
    again.resume();
    await again.idle();
    assert.deepEqual([again.get(job.id).state, again.get(job.id).step], ['failed', 'verify'], String(why));
    assert.match(again.get(job.id).problem!.message, why);
  };
  const upload = path.join(p.b.uploadsDir(p.dst), 'aaaaaaaaaaaaaaaa.png');
  fs.writeFileSync(upload, '\0two');
  await check(/aaaaaaaaaaaaaaaa/);
  fs.writeFileSync(upload, '\0one');
  write(path.join(root, 'kept.txt'), 'tampered');
  await check(/uncommitted work of work/);
  write(path.join(root, 'kept.txt'), 'two\n');
  const head = sh(root, 'rev-parse', 'feat/x');
  sh(root, 'update-ref', 'refs/heads/feat/x', 'main');
  await check(/branch feat\/x/);
  sh(root, 'update-ref', 'refs/heads/feat/x', head);
  const stash = sh(root, 'rev-parse', 'stash@{0}');
  sh(root, 'stash', 'drop', '-q');
  await check(/stash@\{0\}/);
  sh(root, 'stash', 'store', '-m', 'back', stash);
  const row = db.prepare(`SELECT * FROM requests WHERE workspace_id = ? AND id != 'req_own'`).get(p.dst) as Record<string, string>;
  db.prepare(`DELETE FROM requests WHERE id = ?`).run(row.id!);
  await check(/1 of requests/);
  db.prepare(`DELETE FROM migration_handoffs WHERE export_id = ?`).run(job.exportId);
  await check(/1 of the handoffs/);
});

test('what the running server prunes by itself doesn’t fail verification; a lost record does', async () => {
  const p = await pair('Q');
  const req = JSON.parse((db.prepare(`SELECT json FROM requests WHERE workspace_id = ?`).get(p.src) as { json: string }).json);
  const card = (tab: string, requestId: string | null, summary: string) => JSON.stringify({ id: `done:${tab}`, workspaceId: p.src, kind: 'done', title: 'A is asking you', summary, at: 5, orchestratorId: tab, paneId: null, requestId });
  db.exec(`CREATE TABLE IF NOT EXISTS attention_done (id TEXT PRIMARY KEY, workspace_id TEXT NOT NULL, json TEXT NOT NULL, at INTEGER NOT NULL); CREATE TABLE IF NOT EXISTS attention_settled (id TEXT PRIMARY KEY, workspace_id TEXT NOT NULL, json TEXT NOT NULL, at INTEGER NOT NULL);
    CREATE TABLE IF NOT EXISTS attention_cleared (id TEXT PRIMARY KEY, workspace_id TEXT NOT NULL, json TEXT NOT NULL, at INTEGER NOT NULL); CREATE TABLE IF NOT EXISTS attention_dismissed (id TEXT PRIMARY KEY, fingerprint TEXT NOT NULL, at INTEGER NOT NULL);
    CREATE TABLE IF NOT EXISTS attention_snoozed (id TEXT PRIMARY KEY, workspace_id TEXT NOT NULL, orchestrator_id TEXT, until INTEGER NOT NULL, at INTEGER NOT NULL, key TEXT NOT NULL)`);
  const [live, asked] = [`${p.src}:tLive`, `${p.src}:tAsked`];
  db.prepare(`INSERT INTO attention_done VALUES (?, ?, ?, 5)`).run(`done:${live}`, p.src, card(live, null, 'I found two ways.\nShould I drop the old column? It is unused.'));
  // This Session's request already has an unanswered decision: no second card.
  db.prepare(`INSERT INTO requests (id, workspace_id, updated_at, json) VALUES ('req_pend0001', ?, 1, ?)`).run(p.src, JSON.stringify({ ...req, id: 'req_pend0001', status: 'review', sessions: [{ orchestratorId: asked, paneId: 'p', label: 'A' }], chat: { kind: 'decision', question: 'Ship?', refs: [], anchor: { paneId: `agent:${p.src}`, at: 1 }, chosen: null } }));
  db.prepare(`INSERT INTO attention_done VALUES (?, ?, ?, 5)`).run(`done:${asked}`, p.src, card(asked, 'req_pend0001', 'Ship it now?'));
  for (const t of ['settled', 'cleared']) db.prepare(`INSERT INTO attention_${t} VALUES (?, ?, '{"id":"x"}', 1)`).run(`${t}:${live}`, p.src);
  db.prepare(`INSERT INTO attention_dismissed VALUES (?, 'f', 1)`).run(`pr:${live}`);
  db.prepare(`INSERT INTO attention_snoozed VALUES (?, ?, ?, 9, 1, '"k"')`).run(`s:${live}`, p.src, live);
  const to = new Jobs(p.host);
  const { job, m } = await ready(p, to);
  const tables = ['attention_done', 'attention_settled', 'attention_cleared', 'attention_dismissed', 'attention_snoozed'];
  for (const t of tables) assert.ok(m.records.some((r) => r.table === t), t);
  await to.start(job.id);
  await to.idle();
  assert.equal(to.get(job.id).state, 'done', JSON.stringify(to.get(job.id).problem));
  // Everything is pruned, and the receipt step's check runs again after a restart.
  for (const t of tables) db.exec(`DELETE FROM ${t}`);
  edit(job.id, (s) => Object.assign(s.wire, { state: 'running', step: 'verify', done: STEPS.slice(0, 5), receipt: null }));
  const again = new Jobs(p.host);
  again.resume();
  await again.idle();
  assert.equal(again.get(job.id).state, 'done', JSON.stringify(again.get(job.id).problem));
  assert.equal((await p.from.receive(job.exportId, again.get(job.id).receipt)).state, 'moved');

  // The open question is a pending decision, once, pointing at the closed Session.
  const cards = (db.prepare(`SELECT json FROM requests WHERE workspace_id = ?`).all(p.dst) as { json: string }[]).map((r) => JSON.parse(r.json) as RequestRecord).filter(pendingChat);
  assert.deepEqual(cards.map((c) => c.chat!.question).sort(), ['Ship?', 'Should I drop the old column?']);
  const q = cards.find((c) => c.chat!.question !== 'Ship?')!;
  assert.equal(q.status, 'review');
  assert.match(q.chat!.context!, /two ways/);
  assert.equal(q.chat!.anchor.paneId, `agent:${p.dst}`);
  assert.deepEqual([q.chat!.choices, q.chat!.chosen], [[], null]);
  const closed = (db.prepare(`SELECT json FROM closed_sessions WHERE workspace_id = ?`).all(p.dst) as { json: string }[]).map((r) => JSON.parse(r.json)).find((c) => c.name === 'Live');
  assert.equal(q.chat!.refs[0]!.id, closed.orchestratorId);
  // As the existing card code shows it: Open goes to the closed Session.
  const shown = retarget(decisionItem(q, p.dst, { orchestratorId: q.chat!.anchor.orchestratorId ?? null, paneId: null }), { orchestrators: [], closedTab: (t) => (t === closed.orchestratorId ? { closedId: closed.id, reopenedAs: null } : null), request: () => q });
  assert.deepEqual([shown.closedId, shown.title, shown.kind], [closed.id, 'Should I drop the old column?', 'approval']);

  db.prepare(`DELETE FROM requests WHERE workspace_id = ? AND id != ? AND id = (SELECT id FROM requests WHERE workspace_id = ? AND json NOT LIKE '%"chat"%' LIMIT 1)`).run(p.dst, q.id, p.dst);
  edit(job.id, (s) => Object.assign(s.wire, { state: 'running', step: 'verify', done: STEPS.slice(0, 5), receipt: null }));
  const lost = new Jobs(p.host);
  lost.resume();
  await lost.idle();
  assert.match(lost.get(job.id).problem!.message, /1 of requests/);
});

test('an agent can only help a failed restore or verify, and only the check decides', async () => {
  const p = await pair('N');
  const to = new Jobs(p.host);
  const { job } = await ready(p, to);
  await assert.rejects(to.assist(job.id), { status: 409 });
  const root = path.join(p.b.code, 'app');
  // Verification fails because someone edited a moved file.
  const add = p.host.addPlaybook;
  p.host.addPlaybook = (w, t) => {
    write(path.join(root, 'kept.txt'), 'edited\n');
    return add(w, t);
  };
  await to.start(job.id);
  await to.idle();
  assert.deepEqual([to.get(job.id).state, to.get(job.id).step], ['failed', 'verify']);
  await assert.rejects(to.assist(job.id), /Claude Code/); // none here
  let status: 'working' | 'idle' | null = 'working';
  let prompts = 0;
  let brief = '';
  let fix = () => {};
  p.host.startAssist = async (o) => {
    brief = o.brief;
    setTimeout(() => (status = 'idle'), 30);
    return 'pane1';
  };
  p.host.assistStatus = () => status;
  p.host.promptAssist = async () => {
    prompts++;
    fix();
  };
  await to.assist(job.id);
  await until(() => to.get(job.id).assist?.state === 'gave-up');
  assert.deepEqual([to.get(job.id).state, to.get(job.id).assist!.attempts, prompts], ['failed', 2, 1]);
  assert.match(brief, /do not sign in[\s\S]*Do not push/);
  assert.ok(!brief.includes('migration/') && !brief.includes('manifest') && !brief.includes('Old Mac'));
  // The second attempt fixes it.
  status = 'idle';
  fix = () => write(path.join(root, 'kept.txt'), 'two\n');
  await to.assist(job.id);
  await until(() => to.get(job.id).state === 'done');
  assert.equal(to.get(job.id).assist!.state, 'solved');

  // A restart during an assist checks at once, whatever became of the agent.
  edit(job.id, (s) => Object.assign(s.wire, { state: 'failed', step: 'verify', done: STEPS.slice(0, 5), receipt: null, assist: { state: 'working', step: 'verify', paneId: 'gone', attempts: 0, maxAttempts: 2, note: null } }));
  status = null;
  const again = new Jobs(p.host);
  again.resume();
  await until(() => again.get(job.id).state === 'done');
  assert.match(assistBrief({ ...job, root, problem: { code: 'internal', message: `x ghp_${'a1B2'.repeat(9)}`, command: null } }), /\[redacted\]/);
  const { env, permissions: { allow, deny, defaultMode } } = assistSettings();
  assert.equal(defaultMode, 'dontAsk');
  // Nothing that reaches a remote, edits config, takes diff options (`--output=`), or moves or deletes a ref.
  assert.ok(!allow.some((r) => /^Bash\((?!git )|^Bash\(git (?:push|fetch|pull|remote|config|clone|submodule|log|show|diff|rev-list|checkout|switch|update-ref|worktree add|stash push)[ )]|^Bash\(git -/.test(r)), allow.join());
  for (const d of ['Read(.git/config)', 'Read(**/.git/config)', 'Read(**/.git-credentials)', 'Edit(**/.git/**)', 'Write(**/.git/**)', 'Bash(*>*)', 'Bash(git branch -D *)', 'Bash(git stash drop *)', 'Bash(git worktree remove *)']) assert.ok(deny.includes(d), d);
  assert.deepEqual([env.GIT_ALLOW_PROTOCOL, env.GIT_SSH_COMMAND, env.GIT_TERMINAL_PROMPT, env.GIT_CONFIG_COUNT], ['none', '/usr/bin/false', '0', '3']);
  // Its settings are not in a folder it may write to.
  const dir = path.join(p.b.home, 'assist');
  const args = assistArgs(dir, path.join(dir, 'brief'));
  assert.ok(args.includes(`--add-dir=${path.join(dir, 'brief')}`) && args.includes(path.join(dir, 'settings.json')));
  // The environment alone stops git: no remote, no hook, whatever the repository's own config says.
  const probe = path.join(p.b.home, 'probe');
  fs.mkdirSync(probe);
  sh(probe, 'init', '-q', '-b', 'main', '.');
  commit(probe, 'x', '1\n');
  sh(probe, 'remote', 'add', 'origin', p.remote);
  write(path.join(probe, '.git/hooks/post-checkout'), `#!/bin/sh\ntouch ${probe}/ran\n`);
  fs.chmodSync(path.join(probe, '.git/hooks/post-checkout'), 0o755);
  sh(probe, 'config', 'core.fsmonitor', `touch ${probe}/ran; false`);
  const bound = (...a: string[]) => spawnSync('git', ['-C', probe, ...a], { env: { ...process.env, ...env }, encoding: 'utf8' });
  for (const a of [['push', 'origin', 'HEAD:probe'], ['fetch', 'origin'], ['push', 'git@github.com:a/b.git', 'HEAD:x'], ['push', 'https://github.com/a/b', 'HEAD:x']]) assert.match(bound(...a).stderr, /not allowed/, a.join(' '));
  assert.equal(bound('status').status, 0);
  assert.equal(bound('checkout', '-q', '-b', 'y').status, 0);
  assert.ok(!fs.existsSync(path.join(probe, 'ran')));
  assert.equal(sh(p.remote, 'for-each-ref', 'refs/heads/probe'), '');
  // `git branch --` only ever makes a branch.
  assert.notEqual(bound('branch', '--', '-D', 'y').status, 0);
  assert.notEqual(bound('branch', '--', 'main', 'y').status, 0);
});

test('pause stops after the step under way and goes on from there', async () => {
  const p = await pair('O');
  const to = new Jobs(p.host);
  const { job } = await ready(p, to);
  const open = p.host.openWorkspace;
  p.host.openWorkspace = async (r) => {
    await to.pause(job.id);
    return open(r);
  };
  await to.start(job.id);
  await to.idle();
  assert.deepEqual([to.get(job.id).state, to.get(job.id).done.at(-1)], ['paused', 'clone']);
  await to.retry(job.id);
  await to.idle();
  assert.equal(to.get(job.id).state, 'done');
});
