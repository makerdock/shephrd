import assert from 'node:assert/strict';
import fs from 'node:fs';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { after, before, beforeEach, test } from 'node:test';

// A server on a port other than 4848 (a dev server beside the installed one), over a private herdr socket.
const dir = fs.mkdtempSync(path.join(os.tmpdir().length > 60 ? '/tmp' : os.tmpdir(), 'shr-env-'));
process.env.HERDR_SOCKET_PATH = path.join(dir, 'herdr.sock');
process.env.SHEPHRD_PORT = '4867';
const { createTab, createWorkspace, createWorktree, paneEnv, splitPane } = await import('./client.ts');

const calls: { method: string; params: Record<string, any> }[] = [];
const panes = [{ pane_id: 'wN:p1', tab_id: 'wN:t1', workspace_id: 'wN' }];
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
      const result =
        req.method === 'tab.create' ? { tab: { tab_id: 'w1:t9' }, root_pane: { pane_id: 'w1:p9' } }
        : req.method === 'workspace.create' ? { workspace: { workspace_id: 'w2' } }
        : req.method === 'pane.split' ? { pane: { pane_id: 'wN:p2' } }
        : req.method === 'worktree.create' ? { workspace: { workspace_id: 'wN' }, worktree: { checkout_path: '/tmp/wt', branch: 'b' } }
        : req.method === 'session.snapshot' ? { snapshot: { workspaces: [], tabs: [], panes, agents: [] } }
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

const ENV = { SHEPHRD_PORT: '4867' };

test("a pane's environment names this server's port, not the 4848 default", () => {
  assert.deepEqual(paneEnv(), ENV);
});

test('tab.create, workspace.create and pane.split start the pane with SHEPHRD_PORT', async () => {
  await createTab('w1', '/tmp', 'Session');
  await createWorkspace('/tmp', 'ws');
  assert.equal(await splitPane('w1:p9', '/tmp'), 'wN:p2');
  assert.deepEqual(calls.map((c) => [c.method, c.params.env]), [['tab.create', ENV], ['workspace.create', ENV], ['pane.split', ENV]]);
});

test("a Worker's worktree pane (worktree.create takes no env) is swapped for a split that has it", async () => {
  const wt = await createWorktree({ workspaceId: 'w1', branch: 'b', base: 'main', label: 'Worker' });
  assert.deepEqual(wt, { workspaceId: 'wN', path: '/tmp/wt', branch: 'b', paneId: 'wN:p2', tabId: 'wN:t1' });
  const split = calls.find((c) => c.method === 'pane.split')!;
  assert.deepEqual(split.params, { target_pane_id: 'wN:p1', direction: 'right', cwd: '/tmp/wt', focus: false, env: ENV });
  assert.deepEqual(calls.find((c) => c.method === 'pane.close')?.params, { pane_id: 'wN:p1' });
  assert.ok(calls.findIndex((c) => c.method === 'pane.split') < calls.findIndex((c) => c.method === 'pane.close'), 'the split opens before the old pane closes, so the tab never empties');
});
