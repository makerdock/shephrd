import assert from 'node:assert/strict';
import { test } from 'node:test';
import type { ClosedSession, Orchestrator, RequestRecord } from '@shephrd/shared';
import { NO_TAB_MS, trackSessions } from './session-tracker.ts';

const NOW = 10_000_000;

const req = (id: string, over: Partial<RequestRecord> = {}): RequestRecord => ({
  id, workspaceId: 'w1', text: `ask ${id}`, prompt: null, status: 'in-progress', sessions: [], prs: [], createdAt: NOW - 60_000, updatedAt: NOW - 30_000, ...over,
});

const live = (id: string, requestId: string | null, over: Record<string, unknown> = {}): Orchestrator =>
  ({
    id, workspaceId: 'w1', name: `Session ${id}`, level: 'project', status: 'working', needsYou: false, lastActivityAt: NOW,
    session: { herdrWorkspaceId: 'w1', branch: `feat/${id}`, path: '/x', requestId },
    ...over,
  }) as unknown as Orchestrator;

const closedRow = (id: string, requestId: string | null, over: Partial<ClosedSession> = {}): { closed: ClosedSession; archived: boolean } => ({
  closed: { id: `cs_${id}`, workspaceId: 'w1', name: `Closed ${id}`, orchestratorId: id, agentKind: 'claude', agentSessionId: null, cwd: '/x', branch: `feat/${id}`, isWorktree: true, worktreeKept: false, kept: [], requestId, kind: null, prs: [], reason: 'closed', auto: false, closedAt: NOW - 1000, ...over } as ClosedSession,
  archived: false,
});

const state = (rows: ReturnType<typeof trackSessions>, id: string) => rows.find((r) => r.id === id)?.state;

test('a live Session is running, blocked when it needs you, done once completed', () => {
  const rows = trackSessions({
    now: NOW,
    requests: [req('r1'), req('r2'), req('r3')],
    orchestrators: [live('a', 'r1'), live('b', 'r2', { needsYou: true }), live('c', 'r3', { completedAt: NOW - 5 })],
    closed: [],
  });
  assert.equal(state(rows, 'a'), 'running');
  assert.equal(state(rows, 'b'), 'blocked');
  assert.equal(state(rows, 'c'), 'done');
  assert.equal(rows.find((r) => r.id === 'a')?.branch, 'feat/a');
});

test('tabs the Workspace agent did not start are not tracked', () => {
  const noSession = live('x', null);
  delete (noSession as { session?: unknown }).session;
  assert.deepEqual(trackSessions({ now: NOW, requests: [], orchestrators: [noSession, live('w', null, { level: 'workspace' })], closed: [] }), []);
});

test('closed Sessions stay: done when delivered, closed otherwise, archived ones too, with their PRs', () => {
  const rows = trackSessions({
    now: NOW,
    requests: [req('r1', { status: 'done' }), req('r2')],
    orchestrators: [],
    closed: [
      closedRow('a', 'r1'),
      closedRow('b', 'r2'),
      { ...closedRow('c', 'r2', { prs: [{ url: 'https://github.com/o/r/pull/9', number: 9, state: 'merged' }] }), archived: true },
      closedRow('d', null),
    ],
  });
  assert.equal(state(rows, 'a'), 'done');
  assert.equal(state(rows, 'b'), 'closed');
  assert.equal(state(rows, 'c'), 'done');
  assert.equal(rows.find((r) => r.id === 'c')?.archived, true);
  assert.equal(rows.find((r) => r.id === 'c')?.prs[0]?.number, 9);
  assert.equal(rows.find((r) => r.id === 'a')?.closedId, 'cs_a');
  assert.equal(state(rows, 'd'), undefined, 'a Project closed with no request is not a Workspace agent Session');
});

test('a ledger-only Session is queued, closed after ten minutes, closed when cancelled, done when its request is', () => {
  const s = (id: string) => [{ orchestratorId: id, paneId: 'p', label: `Label ${id}` }];
  const rows = trackSessions({
    now: NOW,
    requests: [
      req('r1', { sessions: s('q') }),
      req('r2', { sessions: s('old'), createdAt: NOW - NO_TAB_MS - 1 }),
      req('r3', { sessions: s('can'), status: 'cancelled' }),
      req('r4', { sessions: s('dn'), status: 'done' }),
    ],
    orchestrators: [],
    closed: [],
  });
  assert.deepEqual(['q', 'old', 'can', 'dn'].map((id) => state(rows, id)), ['queued', 'closed', 'closed', 'done']);
  assert.equal(rows.find((r) => r.id === 'q')?.title, 'Label q');
  assert.equal(rows.find((r) => r.id === 'q')?.endedAt, null);
});

test('a Session in the ledger, the closed list and live is one row (the live one wins); a reopened original is not a ghost', () => {
  const r = req('r1', { sessions: [{ orchestratorId: 'a', paneId: 'p', label: 'A' }, { orchestratorId: 'old', paneId: 'p', label: 'A' }] });
  const rows = trackSessions({ now: NOW, requests: [r], orchestrators: [live('a', 'r1')], closed: [closedRow('a', 'r1')], reopened: new Set(['old']) });
  assert.equal(rows.length, 1);
  assert.equal(rows[0]?.title, 'Session a');
});

test('order: active first then ended, each newest first, stable ties; 150 closed rows all stay', () => {
  const closed = Array.from({ length: 150 }, (_, i) => closedRow(`c${i}`, 'r1', { closedAt: NOW - 1000 - i }));
  const base = { now: NOW, requests: [req('r1'), req('r2', { createdAt: NOW - 10 })], closed };
  const rows = trackSessions({ ...base, orchestrators: [live('a', 'r1'), live('b', 'r2')] });
  assert.equal(rows.length, 152);
  assert.deepEqual(rows.slice(0, 2).map((r) => r.id), ['b', 'a']);
  assert.equal(rows[2]?.id, 'c0');
  assert.equal(rows.at(-1)?.id, 'c149');
  assert.deepEqual(trackSessions({ ...base, orchestrators: [live('b', 'r2'), live('a', 'r1')] }).map((r) => r.id), rows.map((r) => r.id));
});
