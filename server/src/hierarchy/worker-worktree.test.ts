import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { after, before, beforeEach, test } from 'node:test';

const dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir().length > 60 ? '/tmp' : os.tmpdir(), 'shr-wkwt-')));
process.env.HERDR_SOCKET_PATH = path.join(dir, 'herdr.sock');
const { createWorkerWorktree } = await import('./worker-worktree.ts');

const git = (cwd: string, ...args: string[]) => execFileSync('git', ['-C', cwd, ...args], { encoding: 'utf8', env: { ...process.env, GIT_AUTHOR_NAME: 't', GIT_AUTHOR_EMAIL: 't@t', GIT_COMMITTER_NAME: 't', GIT_COMMITTER_EMAIL: 't@t' } }).trim();

// /main is the primary repo; /linked is a linked worktree of it (the Workspace root herdr refuses to start worktrees from).
const main = path.join(dir, 'shephrd');
const linked = path.join(dir, 'shephrd-dev');
fs.mkdirSync(main);
git(main, 'init', '-q', '-b', 'main');
git(main, 'commit', '-q', '--allow-empty', '-m', 'init');
git(main, 'worktree', 'add', '-q', '-b', 'feat/parent', linked);

const calls: { method: string; params: Record<string, any> }[] = [];
const server = net.createServer((socket) => {
  socket.setEncoding('utf8');
  let buf = '';
  socket.on('data', (chunk: string) => {
    buf += chunk;
    let nl: number;
    while ((nl = buf.indexOf('\n')) >= 0) {
      const req = JSON.parse(buf.slice(0, nl));
      buf = buf.slice(nl + 1);
      calls.push({ method: req.method, params: req.params });
      // herdr's own rule: worktree actions must start from the repo's parent workspace.
      if (req.method === 'worktree.create' && req.params.workspace_id === 'w1') {
        socket.write(JSON.stringify({ id: req.id, error: { code: 'linked_worktree_source', message: 'New and open worktree actions start from the repo parent workspace.' } }) + '\n');
        continue;
      }
      const result =
        req.method === 'tab.create' ? { tab: { tab_id: 'w1:t9' }, root_pane: { pane_id: 'w1:p9' } }
        : req.method === 'worktree.create' ? { workspace: { workspace_id: 'wN' }, worktree: { checkout_path: '/tmp/wt', branch: 'b' } }
        : req.method === 'pane.split' ? { pane: { pane_id: 'wN:p2' } }
        : req.method === 'session.snapshot' ? { snapshot: { workspaces: [], tabs: [], panes: [{ pane_id: 'wN:p1', tab_id: 'wN:t1', workspace_id: 'wN' }], agents: [] } }
        : {};
      socket.write(JSON.stringify({ id: req.id, result }) + '\n');
    }
  });
});
before(() => new Promise<void>((resolve) => server.listen(process.env.HERDR_SOCKET_PATH, resolve)));
beforeEach(() => void (calls.length = 0));
after(() => {
  server.close();
  fs.rmSync(dir, { recursive: true, force: true });
});

test("a Worker spawned from a linked-worktree Workspace root gets a git worktree and a tab in the same Workspace", async () => {
  const wt = await createWorkerWorktree({ workspaceId: 'w1', root: linked, repoName: 'shephrd-dev', branch: 'feat/slice-a-1234', base: 'feat/parent', label: 'Slice A' });
  assert.ok(!calls.some((c) => c.method === 'worktree.create'), 'herdr refuses worktree.create from a linked root, so it is not asked');
  assert.deepEqual(calls.find((c) => c.method === 'tab.create')?.params.workspace_id, 'w1');
  assert.deepEqual([wt.workspaceId, wt.paneId, wt.tabId, wt.workerId], ['w1', 'w1:p9', 'w1:t9', 'w1:t9']);
  assert.equal(path.basename(path.dirname(wt.path)), 'shephrd', 'filed under the main repo name, not the linked checkout');
  assert.equal(git(wt.path, 'rev-parse', '--abbrev-ref', 'HEAD'), 'feat/slice-a-1234');
  assert.equal(git(wt.path, 'rev-parse', 'HEAD'), git(main, 'rev-parse', 'feat/parent'));
  assert.equal(git(wt.path, 'rev-parse', '--path-format=absolute', '--git-common-dir'), path.join(main, '.git'));

  // Cleanup: the tab closes, the worktree and the branch go.
  await wt.remove();
  assert.equal(calls.at(-1)?.method, 'tab.close');
  assert.ok(!fs.existsSync(wt.path));
  assert.ok(!git(main, 'branch', '--list', 'feat/slice-a-1234'));
});

test('a primary checkout still uses herdr worktree.create, its own workspace, removed with worktree.remove', async () => {
  const wt = await createWorkerWorktree({ workspaceId: 'w2', root: main, repoName: 'shephrd', branch: 'b', base: 'main', label: 'Worker' });
  assert.equal(calls.find((c) => c.method === 'worktree.create')?.params.workspace_id, 'w2');
  assert.equal(wt.workerId, 'wN');
  await wt.remove();
  assert.deepEqual(calls.at(-1), { method: 'worktree.remove', params: { workspace_id: 'wN', force: true } });
});
