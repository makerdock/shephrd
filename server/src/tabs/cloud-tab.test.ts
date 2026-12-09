import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import type { Workspace } from '@shephrd/shared';
import { CloudError } from '../cloud/lifecycle.ts';
import { startCloudTab } from './cloud-tab.ts';

const ws = { id: 'w1', name: 'repo', root: '/tmp/repo' } as unknown as Workspace;
const spawned = { orchestratorId: 'w1:t9', paneId: 'p9', herdrWorkspaceId: 'h', branch: 'feat/x', path: '', requestId: 'r', kind: 'feature', outcome: 'pr', worktree: false, runner: 'cloud', box: 'box1' } as const;

describe('an Instabox Session from the + menu', () => {
  it('starts a cloud Session chosen by the user, labelled from the first line', async () => {
    let seen: any;
    const out = await startCloudTab(ws, 'Fix the flaky login test\nit fails on CI', { enabled: () => true, spawn: async (_w, o) => ((seen = o), spawned as any) });
    assert.deepEqual(out, { status: 200, body: { tabId: 'w1:t9', paneId: 'p9' } });
    assert.equal(seen.runner, 'cloud');
    assert.equal(seen.runnerBy, 'user');
    assert.equal(seen.title, 'Fix the flaky login test');
    assert.equal(seen.prompt, 'Fix the flaky login test\nit fails on CI');
    assert.equal(seen.kind, 'feature');
  });

  it('says so when Instabox is off, and never starts anything', async () => {
    let called = false;
    const out = await startCloudTab(ws, 'x', { enabled: () => false, spawn: async () => ((called = true), spawned as any) });
    assert.equal(out.status, 409);
    assert.match((out.body as any).error, /Settings → Instabox/);
    assert.equal(called, false);
  });

  it('passes a cloud cap refusal and a repo that cannot run in a box through as plain errors', async () => {
    const capped = await startCloudTab(ws, 'x', { enabled: () => true, spawn: async () => { throw new CloudError(429, 'daily cloud cap reached'); } });
    assert.deepEqual(capped, { status: 429, body: { error: 'daily cloud cap reached' } });
    const noOrigin = await startCloudTab(ws, 'x', { enabled: () => true, spawn: async () => { throw new Error('repo has no GitHub origin remote, so a cloud box has nothing to clone. Use runner: local.'); } });
    assert.equal(noOrigin.status, 422);
    assert.match((noOrigin.body as any).error, /no GitHub origin/);
  });
});
