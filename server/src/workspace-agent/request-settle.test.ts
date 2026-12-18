import { test } from 'node:test';
import assert from 'node:assert/strict';
import type { RequestRecord } from '@shephrd/shared';

/**
 * A request's status from facts (request-settle.ts), against the real ledger and closed-Session archive (SQLite in a
 * temp SHEPHRD_DATA_DIR). `gh` is stood in: `branchPrs` and `prState` are passed in.
 */

const { recordClosed } = await import('./archive.ts');
const { getRequest, newRequest, saveRequest } = await import('./ledger.ts');
const { fateOf, requestsOfTab, resetSettleLookups, settleRequests, settleStatus } = await import('./request-settle.ts');

type Subject = Pick<RequestRecord, 'status' | 'outcome' | 'chat' | 'sessions' | 'prs'>;
const WS = 'wSettle';
const pr = (n: number) => `https://github.com/acme/app/pull/${n}`;

function request(tabs: string[], patch: Partial<RequestRecord> = {}): RequestRecord {
  const r = newRequest(WS, `request for ${tabs.join(', ') || 'nobody'}`, null);
  r.status = 'in-progress';
  r.outcome = 'pr';
  r.sessions = tabs.map((t) => ({ orchestratorId: t, paneId: `${t}:p`, label: t }));
  Object.assign(r, patch);
  return saveRequest(r);
}

function close(tab: string, branch: string | null) {
  return recordClosed({ workspaceId: WS, name: tab, orchestratorId: tab, agentKind: 'claude', agentSessionId: null, cwd: `/wt/${tab}`, branch, isWorktree: !!branch, worktreeKept: false, kept: [], requestId: null, kind: null, prs: [], reason: 'pushed', auto: false } as never);
}

const deps = (over: Partial<Parameters<typeof settleRequests>[2]> = {}) => ({ live: new Set<string>(), prState: async () => 'open' as const, inScope: () => true, branchPrs: async () => [], ...over });

test('settleStatus: leaves alone what is not a closed pr request', () => {
  const base: Subject = { status: 'in-progress', outcome: 'pr', chat: null, sessions: [{ orchestratorId: 't', paneId: 'p', label: 't' }], prs: [] };
  assert.equal(settleStatus({ ...base, status: 'done' }, ['closed'], []), null);
  assert.equal(settleStatus({ ...base, status: 'cancelled' }, ['closed'], []), null);
  assert.equal(settleStatus({ ...base, outcome: 'plan' }, ['closed'], []), null);
  assert.equal(settleStatus({ ...base, chat: {} as never }, ['closed'], []), null);
  assert.equal(settleStatus({ ...base, sessions: [] }, [], []), null);
  assert.equal(settleStatus(base, ['live'], ['merged']), null);
  assert.equal(settleStatus(base, ['closed', 'unknown'], ['merged']), null);
});

test('settleStatus: review while a PR is open or unread, done once all are settled', () => {
  const base: Subject = { status: 'in-progress', outcome: null, chat: null, sessions: [{ orchestratorId: 't', paneId: 'p', label: 't' }], prs: [] };
  assert.equal(settleStatus(base, ['closed'], []), 'done');
  assert.equal(settleStatus(base, ['closed'], ['open']), 'review');
  assert.equal(settleStatus(base, ['closed'], ['merged', 'draft']), 'review');
  assert.equal(settleStatus(base, ['closed'], [null]), 'review');
  assert.equal(settleStatus(base, ['closed'], ['merged', 'closed']), 'done');
  assert.equal(settleStatus({ ...base, status: 'review' }, ['closed'], ['open']), null);
});

test('fateOf: a live tab wins, a reopened one is followed, an unrecorded one is unknown', () => {
  close('wSettle:tClosed', 'feat/a');
  assert.equal(fateOf('wSettle:tClosed', new Set()), 'closed');
  assert.equal(fateOf('wSettle:tClosed', new Set(['wSettle:tClosed'])), 'live');
  assert.equal(fateOf('wSettle:tNever', new Set()), 'unknown');
});

test('a closed Session whose PR the ledger never saw: found by its branch, then review, then done on merge', async () => {
  resetSettleLookups();
  close('wSettle:t1', 'feat/one');
  const r = request(['wSettle:t1']);
  const asked: string[] = [];
  const lookup = async (_root: string, branch: string) => (asked.push(branch), [pr(440)]);

  let changed = await settleRequests([getRequest(r.id)!], '/repo', deps({ branchPrs: lookup }));
  assert.deepEqual(changed.map((x) => x.id), [r.id]);
  assert.equal(getRequest(r.id)!.status, 'review');
  assert.deepEqual(getRequest(r.id)!.prs.map((p) => p.number), [440]);
  assert.deepEqual(asked, ['feat/one']);

  // Still open: nothing changes, and the branch is not looked up again.
  changed = await settleRequests([getRequest(r.id)!], '/repo', deps({ branchPrs: lookup }));
  assert.deepEqual(changed, []);
  assert.deepEqual(asked, ['feat/one']);

  await settleRequests([getRequest(r.id)!], '/repo', deps({ prState: async () => 'merged' }));
  assert.equal(getRequest(r.id)!.status, 'done');
});

test('a PR outside the Workspace repo is not linked; with no PR the closed request is done', async () => {
  resetSettleLookups();
  close('wSettle:t2', 'feat/two');
  const r = request(['wSettle:t2']);
  await settleRequests([getRequest(r.id)!], '/repo', deps({ branchPrs: async () => ['https://github.com/other/repo/pull/1'], inScope: (u) => u.includes('acme/') }));
  assert.equal(getRequest(r.id)!.prs.length, 0);
  assert.equal(getRequest(r.id)!.status, 'done');
});

test('never settles a request with a live or vanished Session, a plan request, or a chat card', async () => {
  resetSettleLookups();
  close('wSettle:t3', 'feat/three');
  const live = request(['wSettle:t3', 'wSettle:tLive']);
  const vanished = request(['wSettle:tGone']);
  const plan = request(['wSettle:t3'], { outcome: 'plan' });
  const none = request([]);
  const list = [live, vanished, plan, none].map((r) => getRequest(r.id)!);
  const changed = await settleRequests(list, '/repo', deps({ live: new Set(['wSettle:tLive']), prState: async () => 'merged' }));
  assert.deepEqual(changed, []);
  for (const r of list) assert.equal(getRequest(r.id)!.status, 'in-progress');
});

test('requestsOfTab: every unfinished request listing the tab, not finished ones or another tab', () => {
  const a = request(['wSettle:t9']);
  const b = request(['wSettle:t8', 'wSettle:t9']);
  request(['wSettle:t9'], { status: 'done' });
  request(['wSettle:t90']);
  assert.deepEqual(requestsOfTab(WS, 'wSettle:t9').map((r) => r.id).sort(), [a.id, b.id].sort());
});
