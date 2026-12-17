import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

/**
 * Reopening a closed cloud Session (cs_486dcb24) never lands in the Workspace root (the primary checkout): it gets a new
 * box on its branch (a `FakeProvider` and a recording herdr), else a worktree on its branch, else an error. Real temp
 * git repos. Plus the guard every branch-bound agent start goes through.
 */
process.env.SHEPHRD_DATA_DIR ??= fs.mkdtempSync(path.join(os.tmpdir(), 'shephrd-reopen-cloud-'));
const { recordClosed, reopenSession } = await import('./archive.ts');
const { newRequest } = await import('./ledger.ts');
const { inPrimaryCheckout, refuseWorkspaceRoot, PrimaryCheckoutError } = await import('../worktrees/primary-guard.ts');
const { worktreeDir } = await import('./sessions.ts');
const { CloudBoxes, CloudError } = await import('../cloud/lifecycle.ts');
const { CloudBridge } = await import('../cloud/bridge.ts');
const { FakeProvider } = await import('../cloud/provider.ts');
const { spawnCloud } = await import('../cloud/session.ts');
const { realpathSync } = fs;

const git = (cwd: string, ...args: string[]) => execFileSync('git', ['-C', cwd, ...args], { encoding: 'utf8' }).trim();
function makeRepo() {
  const base = fs.mkdtempSync(path.join(os.tmpdir(), 'shephrd-reopen-repo-'));
  const root = path.join(base, 'app');
  fs.mkdirSync(root);
  git(root, 'init', '-q', '-b', 'main');
  git(root, '-c', 'user.name=t', '-c', 'user.email=t@t', 'commit', '-q', '--allow-empty', '-m', 'init');
  return root;
}

function fleet(root: string) {
  return { state: { workspaces: [{ id: 'wR', name: 'app', root }] }, refreshNow() {} } as never;
}

/** The record `closeNow` wrote for cs_486dcb24: a cloud Session's pane cwd is the Workspace root, `path` is "". */
function closedCloud(root: string, branch: string, requestId: string | null = null) {
  return recordClosed({
    workspaceId: 'wR', name: '☁︎ Supervisor T6 Mac Overview', orchestratorId: 'wR:t1', agentKind: 'claude', agentSessionId: null,
    cwd: root, branch, isWorktree: false, worktreeKept: false, kept: [], requestId, kind: 'feature', prs: [], reason: 'closed', auto: false,
  });
}

const BRANCH = 'feat/supervisor-t6-mac-overview-e33b';
/** Worktrees live under the data dir by repo and branch: a branch of its own per test keeps one test's from another's. */
let n = 0;
const uniq = () => `${BRANCH}-${++n}`;
const settings = () => ({ snapshot: 'shephrd-base-1', template: null, vcpus: 2, memMib: 4096, autoSuspendMin: 10, deleteAfterHours: 48 });

/**
 * Whether a new box gets NoMac's key. `test-setup.ts` deletes `NOMAC_API_KEY`, and a Mac-flavoured brief (these titles and the reopen
 * brief read as Swift work) makes the box need it, so without this the fixture's real `nomacForBox` refuses every box and the
 * reopen falls back to a worktree. The tests choose: a key (a box starts) or none (the fallback, said out loud).
 */
const nomacVerdict = (noKey = false) => async () =>
  noKey ? { secret: null, reason: 'this Shephrd server has no NoMac key: run `nomac login` on it (or set NOMAC_API_KEY)' } : { secret: 'nomac-test', reason: null };

/** herdr (a recorder: tabs made, agents started locally) and the box side (FakeProvider under the real lifecycle). */
function setup(root: string, opts: { cloud?: boolean; maxBoxes?: number; repo?: string | null; noNomacKey?: boolean } = {}) {
  const created: { cwd: string | null; label: string; tokens: Record<string, string>; typed: string[] }[] = [];
  const started: { kind: string; args: string[] }[] = [];
  const p = new FakeProvider();
  p.handlers.push({ match: 'SHEPHRD_PREWORK_OK', reply: () => ({ code: 0, stdout: 'SHEPHRD_PREWORK_OK\n', stderr: '' }) });
  const rt = { boxes: new CloudBoxes(p, { caps: () => ({ maxBoxes: opts.maxBoxes ?? 4, dailyUsd: 5 }), settings, nomac: nomacVerdict(opts.noNomacKey) }), bridge: new CloudBridge(p, { loopback: async () => ({ status: 200, body: {} }), reportState: async () => {} }) };
  const mirror = {
    createTab: async (_w: string, cwd: string | null, label: string) => (created.push({ cwd, label, tokens: {}, typed: [] }), { tabId: `wR:t${created.length}`, paneId: `wR:p${created.length}` }),
    stampPane: async (paneId: string, tokens: Record<string, string>) => void Object.assign(created[Number(paneId.slice(4)) - 1]!.tokens, tokens),
    closeTab: async () => {},
    waitForShell: async () => {},
    sendText: async (paneId: string, text: string) => void created[Number(paneId.slice(4)) - 1]!.typed.push(text),
    sendKeys: async () => {},
    reportWorking: async () => {},
  };
  const deps = {
    createTab: mirror.createTab,
    stampPane: mirror.stampPane,
    agentName: async (k: string) => `${k}-1`,
    startAgent: async (_p: string, kind: string, _n: string, args: string[]) => void started.push({ kind, args }),
    trustOwnWorktree: () => {},
    startBox: (input: Parameters<typeof spawnCloud>[0]) => spawnCloud(input, rt, mirror),
    cloudEnabled: () => opts.cloud ?? true,
    originRepo: async () => (opts.repo === undefined ? 'makerdock/shephrd' : opts.repo),
    originDefault: async () => 'main',
  };
  return { created, started, p, deps };
}

describe('reopening a closed cloud Session', () => {
  it('carries the closed tab’s todo list to the new tab', async () => {
    const { addTodos, getTodos, saveTodos, unfinishedMessage } = await import('../store/session-todos.ts');
    const root = makeRepo();
    const s = setup(root);
    // The closed tab's id is not the one the reopened tab gets (`wR:t1`, the recorder's first).
    const closed = recordClosed({
      workspaceId: 'wR', name: '☁︎ Todos', orchestratorId: 'wR:t77', agentKind: 'claude', agentSessionId: null,
      cwd: root, branch: BRANCH, isWorktree: false, worktreeKept: false, kept: [], requestId: null, kind: 'feature', prs: [], reason: 'closed', auto: false,
    });
    saveTodos('wR:t77', addTodos([], { titles: ['Write the store', 'Open the PR'] }, 'agent').list);
    const out = await reopenSession(fleet(root), closed, s.deps);
    assert.notEqual(out.tabId, 'wR:t77');
    assert.deepEqual(getTodos(out.tabId).map((t) => t.title), ['Write the store', 'Open the PR']);
    assert.match(unfinishedMessage(getTodos(out.tabId))!, /2 unfinished items/, 'its open items still hold back a delivered report');
  });

  it('starts a new box on its branch and never opens an agent locally', async () => {
    const root = makeRepo();
    const s = setup(root);
    const out = await reopenSession(fleet(root), closedCloud(root, BRANCH), s.deps);
    assert.equal(out.where, 'cloud');
    assert.equal(out.cwd, null);
    assert.equal(out.resumed, false, 'the old box and its conversation are gone: not claimed as resumed');
    assert.equal(out.branch, BRANCH);
    assert.ok(out.box);
    assert.equal(s.started.length, 0, 'nothing is started on this Mac');
    assert.match(s.p.calls.find((c) => c.op === 'exec')!.args[1] as string, new RegExp(`git switch .* '${BRANCH}'|git show-ref .*${BRANCH}`));
    assert.equal(s.created[0]!.tokens.shephrd_runner, 'cloud');
    assert.equal(s.created[0]!.tokens.shephrd_branch, BRANCH);
  });

  it('over the box caps it reopens in a worktree on its branch, with a warning, not the Workspace root', async () => {
    const root = makeRepo();
    const BRANCH = uniq();
    git(root, 'branch', BRANCH);
    const s = setup(root, { maxBoxes: 0 });
    const out = await reopenSession(fleet(root), closedCloud(root, BRANCH), s.deps);
    assert.equal(out.where, 'worktree');
    assert.equal(out.resumed, false);
    const dir = worktreeDir('app', BRANCH);
    assert.equal(realpathSync(out.cwd!), realpathSync(dir));
    assert.equal(realpathSync(s.created[0]!.cwd!), realpathSync(dir));
    assert.notEqual(realpathSync(s.created[0]!.cwd!), realpathSync(root));
    assert.equal(git(dir, 'rev-parse', '--abbrev-ref', 'HEAD'), BRANCH);
    assert.match(out.warning ?? '', /could not get a new one/);
    assert.match(out.warning ?? '', /box/i);
    assert.deepEqual(s.started.map((x) => x.args), [[]], 'a fresh agent (no --resume) in the worktree');
  });

  it('a Mac task with no NoMac key does not get a box: it reopens in a worktree and the warning names NoMac', async () => {
    const root = makeRepo();
    const BRANCH = uniq();
    git(root, 'branch', BRANCH);
    const s = setup(root, { noNomacKey: true });
    // Swift work by the user's own request, as a new Session is judged (#541): the title alone doesn't say so.
    const req = newRequest('wR', 'Fix the Mac overview screen', 'The overview in mac/Sources/Shephrd/Views is cut off; fix the SwiftUI layout and run swift build.');
    const out = await reopenSession(fleet(root), closedCloud(root, BRANCH, req.id), s.deps);
    assert.equal(out.where, 'worktree');
    assert.match(out.warning ?? '', /NoMac/);
    assert.equal(s.p.calls.filter((c) => c.op === 'create').length, 0, 'no box made');
    assert.notEqual(realpathSync(s.created[0]!.cwd!), realpathSync(root));
  });

  it("regression (#541): a task that isn't Swift work gets its box with no NoMac key, whatever the reopen brief mentions", async () => {
    const root = makeRepo();
    const BRANCH = uniq();
    git(root, 'branch', BRANCH);
    const s = setup(root, { noNomacKey: true });
    const req = newRequest('wR', 'Tidy the overview copy', 'Reword the overview strings in the server docs.');
    const out = await reopenSession(fleet(root), closedCloud(root, BRANCH, req.id), s.deps);
    assert.equal(out.where, 'cloud');
    assert.equal(s.started.length, 0, 'nothing is started on this Mac');
  });

  it('with cloud off, or no GitHub origin, it falls back the same way', async () => {
    for (const o of [{ cloud: false }, { repo: null }]) {
      const root = makeRepo();
      const BRANCH = uniq();
      git(root, 'branch', BRANCH);
      const s = setup(root, o);
      const out = await reopenSession(fleet(root), closedCloud(root, BRANCH), s.deps);
      assert.equal(out.where, 'worktree');
      assert.notEqual(realpathSync(s.created[0]!.cwd!), realpathSync(root));
      assert.equal(s.p.calls.filter((c) => c.op === 'create').length, 0, 'no box made');
    }
  });

  it('an older record (no runner, only the ☁︎ title) is still known as a cloud Session', async () => {
    const root = makeRepo();
    const id = closedCloud(root, BRANCH);
    const s = setup(root);
    const out = await reopenSession(fleet(root), id, s.deps);
    assert.equal(out.where, 'cloud');
  });

  it('with no way back onto its branch it fails, and never opens a tab in the Workspace root', async () => {
    const root = makeRepo(); // the branch exists nowhere
    const s = setup(root, { cloud: false });
    await assert.rejects(reopenSession(fleet(root), closedCloud(root, uniq()), s.deps), /primary checkout|worktree/);
    assert.equal(s.created.length, 0);
    assert.equal(s.started.length, 0);
  });

  it('a Session recorded on a branch in the primary checkout is redirected to a worktree', async () => {
    const root = makeRepo();
    git(root, 'branch', 'feat/plain-1234');
    const id = recordClosed({ workspaceId: 'wR', name: 'Plain', orchestratorId: 'wR:t2', agentKind: 'claude', agentSessionId: 'abc', cwd: root, branch: 'feat/plain-1234', isWorktree: false, worktreeKept: false, kept: [], requestId: null, kind: 'feature', prs: [], reason: 'closed', auto: false });
    const s = setup(root);
    const out = await reopenSession(fleet(root), id, s.deps);
    assert.equal(out.where, 'worktree');
    assert.notEqual(realpathSync(s.created[0]!.cwd!), realpathSync(root));
    assert.equal(out.resumed, true, 'a local conversation is still resumed');
    assert.deepEqual(s.started[0]!.args, ['--resume', 'abc']);
  });

  it('a Project with no branch still reopens in its folder', async () => {
    const root = makeRepo();
    const id = recordClosed({ workspaceId: 'wR', name: 'Project', orchestratorId: 'wR:t3', agentKind: 'claude', agentSessionId: null, cwd: root, branch: null, isWorktree: false, worktreeKept: false, kept: [], requestId: null, kind: null, prs: [], reason: 'closed', auto: false });
    const s = setup(root);
    const out = await reopenSession(fleet(root), id, s.deps);
    assert.equal(out.where, 'folder');
    assert.equal(realpathSync(s.created[0]!.cwd!), realpathSync(root));
  });
});

describe('the Workspace-root guard', () => {
  it('refuses a branch-bound agent in the primary checkout of a repo with commits', async () => {
    const root = makeRepo();
    assert.equal(await inPrimaryCheckout(root, root, BRANCH), true);
    await assert.rejects(refuseWorkspaceRoot(root, root, BRANCH), PrimaryCheckoutError);
    await assert.rejects(refuseWorkspaceRoot(path.join(root, '.'), root, BRANCH), /primary checkout/);
  });

  it('lets through a worktree, a branchless Project, and a repo with no commits (a no-worktree Session)', async () => {
    const root = makeRepo();
    git(root, 'branch', 'feat/x');
    const wt = path.join(path.dirname(root), 'wt');
    git(root, 'worktree', 'add', wt, 'feat/x');
    await refuseWorkspaceRoot(wt, root, 'feat/x');
    await refuseWorkspaceRoot(root, root, null);
    const empty = fs.mkdtempSync(path.join(os.tmpdir(), 'shephrd-empty-repo-'));
    git(empty, 'init', '-q', '-b', 'main');
    await refuseWorkspaceRoot(empty, empty, 'feat/y');
  });
});
