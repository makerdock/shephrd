import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { buildWorkspaces, normalizeSnapshot, type RepoRefs } from '../herdr/model.ts';
import type { RawHerdrSnapshot } from '../herdr/types.ts';
import { cachedRepoRef, originRef, repoRef } from './repo-identity.ts';

// The duplicate "Shephrd" setup, on real temp repos: w1 has its first pane in a subfolder of a linked worktree (herdr
// reports no `worktree`), two more panes in the main checkout; wC is the main checkout.

const git = (cwd: string, ...args: string[]) =>
  execFileSync('git', ['-c', 'user.email=t@t', '-c', 'user.name=t', ...args], { cwd, stdio: 'pipe' }).toString().trim();

function fixture() {
  const tmp = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'repo-merge-')));
  const main = path.join(tmp, 'shephrd');
  fs.mkdirSync(main);
  git(main, 'init', '-q', '-b', 'main');
  fs.writeFileSync(path.join(main, 'a.txt'), 'a');
  git(main, 'add', '.');
  git(main, 'commit', '-q', '-m', 'init');
  const wt = path.join(tmp, 'shephrd-dev');
  git(main, 'worktree', 'add', '-q', '-b', 'dev', wt);
  fs.mkdirSync(path.join(wt, 'server'));
  return { tmp, main, wt, sub: path.join(wt, 'server') };
}

const agent = (id: string, ws: string, tab: string, cwd: string) => ({ agent_status: 'idle' as const, cwd, pane_id: id, tab_id: tab, workspace_id: ws, agent: 'claude' });

function snapshot(f: ReturnType<typeof fixture>): RawHerdrSnapshot {
  const ws = (id: string, label: string, number: number) => ({ workspace_id: id, label, number, agent_status: 'idle' as const, tab_count: 1, pane_count: 1 });
  const tab = (id: string, w: string, label: string, number: number) => ({ tab_id: id, workspace_id: w, label, number, agent_status: 'idle' as const, pane_count: 1 });
  const panes = [
    { pane_id: 'p1', tab_id: 't1', workspace_id: 'w1', cwd: f.sub, agent_status: 'idle' as const },
    { pane_id: 'p2', tab_id: 't2', workspace_id: 'w1', cwd: f.main, agent_status: 'idle' as const },
    { pane_id: 'p3', tab_id: 't3', workspace_id: 'w1', cwd: f.main, agent_status: 'idle' as const },
    { pane_id: 'p4', tab_id: 't4', workspace_id: 'wC', cwd: f.main, agent_status: 'idle' as const },
  ];
  return {
    version: 'test', protocol: 19,
    workspaces: [ws('w1', 'shephrd-dev', 1), ws('wC', 'shephrd', 2)],
    tabs: [tab('t1', 'w1', 'one', 1), tab('t2', 'w1', 'two', 2), tab('t3', 'w1', 'three', 3), tab('t4', 'wC', 'Workspace agent', 1)],
    panes, layouts: [],
    agents: panes.map((p) => agent(p.pane_id, p.workspace_id, p.tab_id, p.cwd)),
  };
}

async function refs(snap: RawHerdrSnapshot): Promise<RepoRefs> {
  const out = new Map();
  for (const w of snap.workspaces) {
    const r = await repoRef(snap.panes.find((p) => p.workspace_id === w.workspace_id)!.cwd);
    if (r) out.set(w.workspace_id, r);
  }
  return out;
}

test('repoRef: main checkout, subfolder and linked worktree share one key and root', async () => {
  const f = fixture();
  const [a, b, c] = await Promise.all([repoRef(f.main), repoRef(f.sub), repoRef(f.wt)]);
  assert.ok(a);
  assert.equal(a.root, f.main);
  assert.deepEqual(b, a);
  assert.deepEqual(c, a);
  assert.equal(await repoRef(f.tmp), null, 'a non-git folder has no repo');
  assert.equal(await repoRef(path.join(f.tmp, 'missing')), null);
});

test('origin fallback: ssh and https forms are one key; two clones are different repos by git key', async () => {
  assert.deepEqual(originRef('git@github.com:Owner/Repo.git'), originRef('https://github.com/owner/repo/'));
  assert.equal(originRef('not a url'), null);
  const f = fixture();
  const clone = path.join(f.tmp, 'clone');
  fs.mkdirSync(clone);
  git(clone, 'init', '-q');
  assert.notEqual((await repoRef(f.main))!.key, (await repoRef(clone))!.key);
});

test('cachedRepoRef runs git once per folder within the ttl', async () => {
  let calls = 0;
  let t = 0;
  const get = cachedRepoRef(1000, () => t, async () => { calls++; return { key: 'git:/x/.git', root: '/x' }; });
  await Promise.all([get(os.tmpdir()), get(os.tmpdir())]);
  assert.equal(calls, 1);
  t = 5000;
  await get(os.tmpdir());
  assert.equal(calls, 2);
});

test('the w1/wC setup is one Workspace, wC keeps its id, every tab is there', async () => {
  const f = fixture();
  const snap = normalizeSnapshot(snapshot(f));
  const before = buildWorkspaces(snap, () => 0, () => false);
  assert.equal(before.length, 2, 'without repo identity it is the bug: two Workspaces');
  const built = buildWorkspaces(snap, () => 0, () => false, await refs(snap));
  assert.equal(built.length, 1);
  const ws = built[0]!;
  assert.equal(ws.id, 'wC', 'the one with the Workspace agent is kept');
  assert.equal(ws.root, f.main);
  assert.equal(ws.name, 'shephrd');
  assert.deepEqual(ws.orchestrators.map((o) => o.id).sort(), ['t1', 't2', 't3', 't4']);
  assert.ok(ws.orchestrators.every((o) => o.workspaceId === 'wC' && o.agents.every((a) => a.workspaceId === 'wC')));
  assert.equal(ws.orchestrators.filter((o) => o.level === 'workspace').length, 1);
});

test('a lone herdr workspace with a subfolder pane gets the repo root and name', async () => {
  const f = fixture();
  const snap = normalizeSnapshot(snapshot(f));
  snap.workspaces = snap.workspaces.filter((w) => w.workspace_id === 'w1');
  const [ws] = buildWorkspaces(snap, () => 0, () => false, await refs(snap));
  assert.equal(ws!.root, f.main);
});

test('different repos stay separate', async () => {
  const f = fixture();
  const other = path.join(f.tmp, 'other');
  fs.mkdirSync(other);
  git(other, 'init', '-q');
  const snap = normalizeSnapshot(snapshot(f));
  snap.panes = snap.panes.map((p) => (p.workspace_id === 'wC' ? { ...p, cwd: other } : p));
  snap.agents = snap.agents.map((a) => (a.workspace_id === 'wC' ? { ...a, cwd: other } : a));
  assert.equal(buildWorkspaces(snap, () => 0, () => false, await refs(snap)).length, 2);
});
