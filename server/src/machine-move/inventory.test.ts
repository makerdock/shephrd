import './test-data-dir.ts';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import { newRequest, saveAgentSession } from '../workspace-agent/ledger.ts';
import { inventory } from './inventory.ts';

test('open and archived Workspaces are both listed, with what blocks them', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'shephrd-inv-'));
  const repo = (name: string, remote: string | null) => {
    const root = path.join(dir, name);
    execFileSync('git', ['init', '-q', root]);
    if (remote) execFileSync('git', ['-C', root, 'remote', 'add', 'origin', remote]);
    return root;
  };
  const a = repo('a', 'git@github.com:Org/App.git');
  const b = repo('b', 'https://github.com/org/app');
  const c = repo('c', null);
  newRequest('winvA', 'open one', null);
  newRequest('winvB', 'archived one', null);
  saveAgentSession('winvB', 'session-id', b, 'sdk');
  newRequest('winvLost', 'no folder', null);
  const inv = await inventory([{ id: 'winvA', name: 'App', root: a }, { id: 'winvC', name: 'C', root: c }], (root) => ({ root, worktrees: null, home: os.homedir() }));
  const of = (id: string) => inv.projects.find((p) => p.workspaceId === id)!;
  assert.deepEqual([of('winvA').archived, of('winvA').blockers, of('winvA').counts.requests], [false, [], 1]);
  assert.equal(of('winvB').archived, true);
  assert.equal(of('winvB').repo!.key, of('winvA').repo!.key); // the same repo, spelled differently
  assert.equal(of('winvB').exclusions.find((e) => e.what === 'workspace_agents')!.count, 1);
  assert.match(of('winvC').blockers[0]!, /no GitHub remote/);
  assert.match(of('winvLost').blockers[0]!, /which folder/);
  fs.rmSync(dir, { recursive: true, force: true });
});
