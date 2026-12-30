import { test, mock } from 'node:test';
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { chmodSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import type { ChatMessage } from '@shephrd/shared';

/**
 * The Pull requests list (`Attention.workspacePrs`) through the real feed and ledger, with a fake `gh` on PATH:
 * - a PR belongs to the Session that raised it (its ledger request, its plan, the harness's "Opened PR" record), never to
 *   a Session that only prints its link while reviewing or merging it, however recently that one was active;
 * - a PR nobody raised here (only mentioned) is not in the list, and neither is one of another repo;
 * - the list lets a settled PR rest 10 minutes; every other `prInfo` caller still reads it again after 90 s.
 */

const bin = mkdtempSync(path.join(tmpdir(), 'shephrd-fake-gh-prs-'));
const stateFile = path.join(bin, 'state.json');
const callsFile = path.join(bin, 'calls.log');
writeFileSync(callsFile, '');
writeFileSync(
  path.join(bin, 'gh'),
  `#!/usr/bin/env node
const fs = require('node:fs');
const [cmd, sub, url] = process.argv.slice(2);
const state = JSON.parse(fs.readFileSync(${JSON.stringify(stateFile)}, 'utf8'));
fs.appendFileSync(${JSON.stringify(callsFile)}, cmd + ' ' + sub + ' ' + (url || '') + '\\n');
if (cmd === 'pr' && sub === 'view' && state.prs[url]) process.stdout.write(JSON.stringify(state.prs[url]));
else if (cmd === 'pr' && sub === 'list') process.stdout.write(JSON.stringify(state.list || []));
else {
  process.stderr.write('not found');
  process.exit(1);
}
`,
);
chmodSync(path.join(bin, 'gh'), 0o755);
// attention.ts and scope.ts read PATH when they load.
process.env.PATH = `${bin}:${process.env.PATH}`;

const realInterval = globalThis.setInterval;
globalThis.setInterval = ((fn: () => void, ms: number) => realInterval(fn, ms).unref()) as typeof setInterval;

const { Attention, prInfo } = await import('./attention.ts');
const { newRequest, saveRequest } = await import('./ledger.ts');
const { setWorkspaceReposForTest } = await import('./scope.ts');

const url = (n: number, repo = 'o/r') => `https://github.com/${repo}/pull/${n}`;
const view = (number: number, p: Record<string, unknown> = {}) => ({
  number,
  title: `PR ${number}`,
  additions: 3,
  deletions: 1,
  author: { login: 'a' },
  state: 'OPEN',
  isDraft: false,
  reviewDecision: null,
  mergeable: 'MERGEABLE',
  mergeStateStatus: 'CLEAN',
  statusCheckRollup: [{ conclusion: 'SUCCESS', status: 'COMPLETED' }],
  baseRefName: 'main',
  headRefName: `b${number}`,
  updatedAt: '2026-11-24T10:00:00Z',
  body: '',
  ...p,
});
const calls = (what: string) => readFileSync(callsFile, 'utf8').split('\n').filter((l) => l === what).length;

/** The harness's own record of a PR its agent opened (transcripts/claude.ts, a `pr-link` line). */
const opened = (u: string): ChatMessage => ({ id: `pr:${u}:1`, role: 'system', text: 'Opened PR', prUrl: u, ts: 1 });
/** An agent printing a PR link; `tagged` is what the Codex, Devin and opencode readers add to any message with one. */
const mention = (id: string, u: string, tagged = false): ChatMessage => ({ id, role: 'assistant', text: `Reviewed ${u}: looks good, merging.`, ts: 2, ...(tagged ? { prUrl: u } : {}) });

const session = (id: string, name: string, lastActivityAt: number, o: Record<string, unknown> = {}) => ({
  id, name, level: 'project', workspaceId: 'wPrs', leadPaneId: `${id}-lead`, lastActivityAt, session: null, plan: null, spawned: [], agents: [], ...o,
});

test('a PR is listed under the Session that raised it, not one that reviews or merges it', async () => {
  const root = mkdtempSync(path.join(tmpdir(), 'shephrd-ws-prs-'));
  setWorkspaceReposForTest(root, ['o/r']);
  const [AUTHORED, CLOSED_AUTHOR, REVIEWERS_OWN, ONLY_MENTIONED, PLANNED, WORKERS, ELSEWHERE] = [url(1), url(2), url(3), url(4), url(5), url(6), url(7, 'other/repo')];
  writeFileSync(stateFile, JSON.stringify({
    prs: {
      [AUTHORED]: view(1), [CLOSED_AUTHOR]: view(2, { state: 'MERGED' }), [REVIEWERS_OWN]: view(3), [ONLY_MENTIONED]: view(4),
      [PLANNED]: view(5), [WORKERS]: view(6), [ELSEWHERE]: view(7),
    },
    // The repo's PRs (`gh pr list`, the same answer for the open and the recent read): the Sessions' own two among them,
    // two live ones nobody here raised, one merged yesterday, one merged long ago, and one on a Session's branch.
    list: [
      ...[1, 5, 20, 21].map((n) => ({ ...view(n), url: url(n), isDraft: n === 21 })),
      { ...view(22, { state: 'MERGED' }), url: url(22), mergedAt: new Date(Date.now() - 86_400_000).toISOString(), closedAt: new Date(Date.now() - 86_400_000).toISOString() },
      { ...view(24, { state: 'CLOSED' }), url: url(24), closedAt: new Date(Date.now() - 30 * 86_400_000).toISOString() },
      { ...view(23), url: url(23), headRefName: 'feat/price-alerts' },
    ],
  }));

  // A Session that closed: its request keeps the PR it raised.
  const gone = newRequest('wPrs', 'Billing migration', null);
  gone.prs = [{ url: CLOSED_AUTHOR, number: 2, title: 'Billing' }];
  saveRequest(gone);

  const author = session('t-author', 'Price alerts', 100, {
    session: { herdrWorkspaceId: 'wPrs', branch: 'feat/price-alerts', path: root, requestId: null },
    plan: { updatedAt: 100, pullRequests: [{ url: PLANNED, number: 5, title: 'planned' }] },
    spawned: [{ paneId: 'author-worker', topic: 'api', kind: 'claude' }],
  });
  // The reviewer moved last, and prints every PR's link.
  const reviewer = session('t-review', 'Review and merge', 9_000);
  const transcripts: Record<string, ChatMessage[]> = {
    't-author-lead': [opened(AUTHORED)],
    'author-worker': [opened(WORKERS)],
    't-review-lead': [
      opened(REVIEWERS_OWN),
      mention('m1', AUTHORED), mention('m2', CLOSED_AUTHOR, true), mention('m3', ONLY_MENTIONED, true), mention('m4', PLANNED), mention('m5', WORKERS, true),
      mention('m6', ELSEWHERE),
    ],
  };
  const ws = { id: 'wPrs', name: 'PRs', root, orchestrators: [reviewer, author] };
  const fleet = Object.assign(new EventEmitter(), {
    state: { workspaces: [ws] },
    orchestrators: () => ws.orchestrators,
    content: async (paneId: string) => (transcripts[paneId] ? { mode: 'transcript', messages: transcripts[paneId] } : null),
    channel: () => null,
    lastMessage: async () => null,
    publishStateSoon: () => {},
    refreshNow: () => {},
  });
  const agents = { state: () => ({ approval: null, lastActivityAt: 0 }), get: () => ({ report: () => {} }) };
  const attention = new Attention(fleet as never, agents as never, {} as never, () => {});

  // The first answer never waits on a cold `gh pr list`: the Session PRs now, the repo rows once the read lands.
  const cold = await attention.workspacePrs('wPrs');
  assert.deepEqual([cold.repoPrs, cold.repoPrsPending], [[], true]);
  // Wait for the read to land, not for a sleep: a call is logged when `gh` starts, and on a loaded machine it finishes much later.
  let list = cold;
  for (let i = 0; i < 600 && list.repoPrsPending; i++) {
    await new Promise((r) => setTimeout(r, 50));
    list = await attention.workspacePrs('wPrs');
  }
  assert.equal(list.repoPrsPending, false);
  const by = new Map(list.prs.map((p) => [p.url, p]));
  assert.deepEqual([...by.keys()].sort(), [AUTHORED, CLOSED_AUTHOR, REVIEWERS_OWN, PLANNED, WORKERS, url(23)].sort(), 'only PRs somebody here raised, in this repo');
  assert.deepEqual([by.get(url(23))?.session.orchestratorId, by.get(url(23))?.session.name], ['t-author', 'Price alerts'], "a repo PR on a Session's branch is that Session's");
  // The rest of the repo: never one a Session raised (#1, #5, #23); open ones (drafts too) first, then recently merged.
  assert.deepEqual(list.repoPrs!.map((p) => [p.number, p.state]), [[21, 'draft'], [20, 'open'], [22, 'merged']]);
  assert.ok(list.repoPrs![2]!.mergedAt, 'a recent row says when it merged');
  assert.equal(by.get(AUTHORED)?.session.orchestratorId, 't-author', 'the quieter author keeps its PR');
  assert.equal(by.get(AUTHORED)?.session.name, 'Price alerts');
  assert.deepEqual([by.get(CLOSED_AUTHOR)?.session.orchestratorId, by.get(CLOSED_AUTHOR)?.session.name, by.get(CLOSED_AUTHOR)?.session.requestId], [null, 'Billing migration', gone.id], 'a closed Session keeps its PR');
  assert.equal(by.get(PLANNED)?.session.orchestratorId, 't-author', "a plan's PR is its Session's");
  assert.deepEqual([by.get(WORKERS)?.session.orchestratorId, by.get(WORKERS)?.worker], ['t-author', 'api'], "a Worker's PR names the Worker");
  assert.equal(by.get(REVIEWERS_OWN)?.session.orchestratorId, 't-review', 'the reviewer still owns the one PR it opened');
  // A Session page filters the list by orchestratorId: the reviewer shows one PR, not six.
  assert.deepEqual(list.prs.filter((p) => p.session.orchestratorId === 't-review').map((p) => p.url), [REVIEWERS_OWN]);

  // The settled-PR rest is the list's alone: 5 minutes on, the list serves the merged PR from the cache and reads the
  // open ones again; a default-TTL caller (a card, auto-close) reads the merged one again, as it did before the list existed.
  // The feed's own first build (it reads the ledger's PRs for cards) is over before the clock moves.
  await attention.flush();
  const settledReads = calls(`pr view ${CLOSED_AUTHOR}`);
  const openReads = calls(`pr view ${AUTHORED}`);
  mock.timers.enable({ apis: ['Date'], now: Date.now() });
  try {
    mock.timers.tick(5 * 60_000);
    await attention.workspacePrs('wPrs');
    assert.equal(calls(`pr view ${CLOSED_AUTHOR}`), settledReads, 'the list lets a merged PR rest');
    assert.equal(calls(`pr view ${AUTHORED}`), openReads + 1, 'an open PR is read again after 90 s');
    assert.equal((await prInfo(CLOSED_AUTHOR))?.state, 'merged');
    assert.equal(calls(`pr view ${CLOSED_AUTHOR}`), settledReads + 1, 'every other caller reads a settled PR again after 90 s');
  } finally {
    mock.timers.reset();
  }
});

test("the PR viewer's owner (prSession): the raising Session live, a closed one by its request or branch, else none", async () => {
  const { recordClosed } = await import('./archive.ts');
  const root = mkdtempSync(path.join(tmpdir(), 'shephrd-ws-own-'));
  setWorkspaceReposForTest(root, ['o/r']);
  const [LIVE_PR, CLOSED_PR, BRANCH_PR, NOBODY] = [url(21), url(22), url(23), url(24)];
  writeFileSync(stateFile, JSON.stringify({ prs: { [LIVE_PR]: view(21), [CLOSED_PR]: view(22), [BRANCH_PR]: view(23), [NOBODY]: view(24) } }));

  // The closed Session's request still names its PR and the tab it ran in.
  const req = newRequest('wOwn', 'Billing', null);
  req.prs = [{ url: CLOSED_PR, number: 22, title: 'Billing' }];
  req.sessions = [{ orchestratorId: 'wOwn:t-gone', paneId: 'p-gone', label: 'Billing' }];
  saveRequest(req);
  const closed = { workspaceId: 'wOwn', agentKind: 'claude', agentSessionId: null, cwd: '/x', isWorktree: true, worktreeKept: false, kept: [], kind: 'feature', prs: [], reason: 'closed', auto: false };
  const goneId = recordClosed({ ...closed, name: 'Billing', orchestratorId: 'wOwn:t-gone', branch: 'feat/billing', requestId: req.id } as never);
  // Closed from the app with no PR recorded anywhere: found by its branch.
  const byBranchId = recordClosed({ ...closed, name: 'Alerts', orchestratorId: 'wOwn:t-alerts', branch: 'feat/alerts', requestId: null } as never);

  const live = { id: 'wOwn:t-live', name: 'Live one', level: 'project', workspaceId: 'wOwn', leadPaneId: 'own-lead', lastActivityAt: 1, session: { branch: 'feat/live', requestId: null }, plan: null, spawned: [], agents: [] };
  const ws = { id: 'wOwn', name: 'Own', root, orchestrators: [live] };
  const fleet = Object.assign(new EventEmitter(), {
    state: { workspaces: [ws] },
    orchestrators: () => ws.orchestrators,
    content: async (paneId: string) => (paneId === 'own-lead' ? { mode: 'transcript', messages: [opened(LIVE_PR)] } : null),
    channel: () => null,
    lastMessage: async () => null,
    publishStateSoon: () => {},
    refreshNow: () => {},
  });
  const agents = { state: () => ({ approval: null, lastActivityAt: 0 }), get: () => ({ report: () => {} }) };
  const attention = new Attention(fleet as never, agents as never, {} as never, () => {});

  assert.deepEqual(await attention.prSession('wOwn', LIVE_PR, 'whatever'), { orchestratorId: 'wOwn:t-live', name: 'Live one', requestId: null, live: true, closedId: null });
  assert.deepEqual(await attention.prSession('wOwn', CLOSED_PR, null), { orchestratorId: null, name: 'Billing', requestId: req.id, live: false, closedId: goneId });
  assert.deepEqual(await attention.prSession('wOwn', BRANCH_PR, 'feat/alerts'), { orchestratorId: null, name: 'Alerts', requestId: null, live: false, closedId: byBranchId });
  assert.equal((await attention.prSession('wOwn', BRANCH_PR, 'feat/live'))?.orchestratorId, 'wOwn:t-live', 'the live Session on the branch');
  assert.equal(await attention.prSession('wOwn', NOBODY, 'feat/unknown'), null);
  assert.equal(await attention.prSession('wOwn', BRANCH_PR, null), null, "a fork's branch name says nothing");
});
