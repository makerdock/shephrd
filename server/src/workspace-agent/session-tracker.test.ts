import assert from 'node:assert/strict';
import { test } from 'node:test';
import type { ClosedSession, Orchestrator, RequestRecord } from '@shephrd/shared';
import { STARTING_MS, trackSessions } from './session-tracker.ts';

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

const pr = (n: number, state: 'merged' | 'open' | null = null) => ({ url: `https://github.com/o/r/pull/${n}`, number: n, state });
const ledgerPr = (n: number) => ({ url: `https://github.com/o/r/pull/${n}`, number: n, title: null });
const led = (id: string) => ({ orchestratorId: id, paneId: 'p', label: `Label ${id}` });
const delivery = (outcome: 'plan' | 'ops' | 'answer', orchestratorId: string | null) => ({ outcome, summary: 's', orchestratorId, deliveredAt: NOW }) as unknown as NonNullable<RequestRecord['delivery']>;

test('a closed pr Session is done only when its PR merged: closing sets every request to done', () => {
  const rows = trackSessions({
    now: NOW,
    requests: [req('r1', { status: 'done' }), req('r2', { prs: [ledgerPr(7)] }), req('r3', { status: 'done', prs: [ledgerPr(8)] })],
    orchestrators: [],
    closed: [
      closedRow('dropped', 'r1'),
      { ...closedRow('auto', 'r1', { prs: [pr(9, 'merged')] }), archived: true },
      // Closed by hand: no PR states on the record, so the request's PR and what was read as merged decide.
      closedRow('byhand', 'r2'),
      closedRow('unmerged', 'r3'),
      closedRow('project', null),
    ],
    merged: (url) => url.endsWith('/7'),
  });
  assert.equal(state(rows, 'dropped'), 'closed');
  assert.equal(state(rows, 'auto'), 'done');
  assert.equal(rows.find((r) => r.id === 'auto')?.archived, true);
  assert.equal(rows.find((r) => r.id === 'auto')?.prs[0]?.number, 9);
  assert.equal(state(rows, 'byhand'), 'done');
  assert.equal(rows.find((r) => r.id === 'byhand')?.prs[0]?.state, 'merged');
  assert.equal(state(rows, 'unmerged'), 'closed');
  assert.equal(rows.find((r) => r.id === 'dropped')?.closedId, 'cs_dropped');
  assert.equal(state(rows, 'project'), undefined, 'a Project closed with no request is not a Workspace agent Session');
});

test('a closed plan, ops or answer Session is done when it delivered, not when a supporting PR merged', () => {
  const rows = trackSessions({
    now: NOW,
    requests: [
      req('r1', { status: 'done', outcome: 'ops' }),
      req('r2', { status: 'done', outcome: 'answer', delivery: delivery('answer', 'answered') }),
      req('r3', { outcome: 'plan', delivery: delivery('plan', 'sentback'), decision: { kind: 'request-changes', note: 'x', at: NOW, by: 'user' } }),
    ],
    orchestrators: [],
    closed: [closedRow('ops', 'r1', { prs: [pr(1, 'merged')] }), closedRow('answered', 'r2'), closedRow('sentback', 'r3')],
  });
  assert.deepEqual(['ops', 'answered', 'sentback'].map((id) => state(rows, id)), ['closed', 'done', 'closed']);
});

test('two Sessions on one request: each ends on its own work', () => {
  const merged = (url: string) => url.endsWith('/5');
  // A planner, then the Session that built its plan (`req.outcome` is now `pr`).
  const planned = req('r1', { status: 'done', outcome: 'pr', delivery: delivery('plan', 'planner'), sessions: [led('planner'), led('builder')], prs: [ledgerPr(5)] });
  let rows = trackSessions({ now: NOW, requests: [planned], orchestrators: [], closed: [closedRow('planner', 'r1'), closedRow('builder', 'r1')], merged });
  assert.deepEqual(['planner', 'builder'].map((id) => [state(rows, id), rows.find((r) => r.id === id)?.outcome]), [['done', 'plan'], ['done', 'pr']]);
  // Two tries at one request: its merged PR says nothing about which of them made it.
  const twice = req('r2', { status: 'done', outcome: 'pr', sessions: [led('try1'), led('try2')], prs: [ledgerPr(5)] });
  rows = trackSessions({ now: NOW, requests: [twice], orchestrators: [], closed: [closedRow('try1', 'r2'), closedRow('try2', 'r2', { prs: [pr(5, 'merged')] })], merged });
  assert.deepEqual(['try1', 'try2'].map((id) => state(rows, id)), ['closed', 'done']);
});

test('Sessions waiting in the local-agent queue are queued rows; queued Projects and Workers are not', () => {
  const q = (id: string, kind: 'session' | 'project' | 'worker') => ({ id, kind, label: `Wait ${id}`, workspaceId: 'w1', queuedAt: NOW - 100 });
  const rows = trackSessions({ now: NOW, requests: [], orchestrators: [], closed: [], queue: [q('sq_1', 'session'), q('q_2', 'session'), q('sq_3', 'project'), q('q_4', 'worker')] });
  assert.deepEqual(rows.map((r) => [r.id, r.state, r.title, r.endedAt]), [['q_2', 'queued', 'Wait q_2', null], ['sq_1', 'queued', 'Wait sq_1', null]]);
});

test('a ledger Session with no tab and no closed record is gone, not queued, unless it came up moments ago', () => {
  const opened: Record<string, number> = { fresh: NOW - 1000, hand: NOW - STARTING_MS - 1, can: NOW - 1000 };
  const rows = trackSessions({
    now: NOW,
    requests: [
      req('r1', { sessions: [led('fresh')] }),
      req('r2', { sessions: [led('hand')] }),
      req('r3', { sessions: [led('can')], status: 'cancelled' }),
      req('r4', { sessions: [led('dn')], outcome: 'answer', status: 'done', delivery: delivery('answer', 'dn') }),
      req('r5', { sessions: [led('norecord')], status: 'done' }),
    ],
    orchestrators: [],
    closed: [],
    openedAt: (id) => opened[id] ?? null,
  });
  assert.deepEqual(['fresh', 'hand', 'can', 'dn', 'norecord'].map((id) => state(rows, id)), ['queued', 'closed', 'closed', 'done', 'closed']);
  assert.equal(rows.find((r) => r.id === 'fresh')?.title, 'Label fresh');
  assert.equal(rows.find((r) => r.id === 'fresh')?.endedAt, null);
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
