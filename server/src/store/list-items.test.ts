import assert from 'node:assert/strict';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import type { ClosedSession, Orchestrator, ProjectPlan, Todo, Wave } from '@shephrd/shared';

// A throwaway shephrd.db: the stores open it on import.
process.env.SHEPHRD_DATA_DIR = mkdtempSync(path.join(tmpdir(), 'shephrd-test-'));
const { readPlan, stampCompletion } = await import('./plans.ts');
const items = await import('./list-items.ts');
const { db } = await import('./db.ts');
const { listClosed, recordClosed } = await import('../workspace-agent/archive.ts');

const ids = { orchestratorId: 'w1:t1', workspaceId: 'w1' };
const todo = (id: string, status: Todo['status']) => ({ id, title: id, status });
const report = (todos: { id: string; status: Todo['status'] }[], extra: Record<string, unknown> = {}) => ({
  title: 'Nested todos',
  waves: [{ n: 1, summary: 'wire types', status: todos.every((t) => t.status === 'merged') ? 'merged' : 'running', todos }],
  ...extra,
});

function plan(todos: Partial<Todo>[], status: ProjectPlan['status'] = 'running'): ProjectPlan {
  const wave: Wave = { n: 1, summary: '', status: 'running', note: null, todos: todos.map((t, i) => ({ id: `t${i}`, title: 't', detail: null, status: 'queued', tag: null, assignee: null, paneId: null, pr: null, meta: null, ...t })) };
  return { ...ids, title: 'p', status, branch: null, prd: null, prdUrl: null, waves: [wave], pullRequests: [], finalPr: null, startedAt: 1, updatedAt: 1 };
}

function orch(over: Partial<Orchestrator> = {}): Orchestrator {
  return {
    id: 'w1:t9', workspaceId: 'w1', name: 'p', leadPaneId: 'p1', agents: [], status: 'idle', lastActivityAt: 0,
    spawnCount: { planners: { total: 0, working: 0, blocked: 0, inProcess: 0 }, tasks: { total: 0, working: 0, blocked: 0 } },
    spawned: [], needsYou: false, level: 'project', plan: null, phase: 'idle', ...over,
  } as Orchestrator;
}

// ---- Completion times on plan items --------------------------------------------------------

test('a todo gets completedAt the first time it is reported merged, and keeps it on repeat reports', () => {
  const first = readPlan(report([todo('R01', 'running'), todo('R02', 'queued')]), ids, null);
  assert.equal(first.waves[0]!.todos[0]!.completedAt, null);

  const done = readPlan(report([todo('R01', 'merged'), todo('R02', 'running')]), ids, first);
  const at = done.waves[0]!.todos[0]!.completedAt;
  assert.equal(typeof at, 'number');

  // Repeat reports, later: the time is not overwritten.
  const again = stampCompletion(readPlan(report([todo('R01', 'merged'), todo('R02', 'running')]), ids, done), done, at! + 60_000);
  assert.equal(again.waves[0]!.todos[0]!.completedAt, at);
  const later = stampCompletion(again, again, at! + 120_000);
  assert.equal(later.waves[0]!.todos[0]!.completedAt, at);
  assert.equal(later.waves[0]!.todos[1]!.completedAt, null);
});

test('waves and the plan itself are stamped once too; leaving done clears the time', () => {
  const a = stampCompletion(plan([{ status: 'merged' }]), null, 1000);
  assert.equal(a.waves[0]!.todos[0]!.completedAt, 1000);
  const done = stampCompletion({ ...a, status: 'done', waves: [{ ...a.waves[0]!, status: 'merged' }] }, a, 2000);
  assert.equal(done.completedAt, 2000);
  assert.equal(done.waves[0]!.completedAt, 2000);
  assert.equal(done.waves[0]!.todos[0]!.completedAt, 1000);
  const repeat = stampCompletion(done, done, 3000);
  assert.equal(repeat.completedAt, 2000);
  assert.equal(repeat.waves[0]!.completedAt, 2000);
  // Reopened: back to running.
  const reopened = stampCompletion({ ...repeat, status: 'running', waves: [{ ...repeat.waves[0]!, todos: [{ ...repeat.waves[0]!.todos[0]!, status: 'running' }] }] }, repeat, 4000);
  assert.equal(reopened.completedAt, null);
  assert.equal(reopened.waves[0]!.todos[0]!.completedAt, null);
});

test('a plan report that omits waves keeps the previous completion times', () => {
  const done = readPlan(report([todo('R01', 'merged')]), ids, null);
  const statusOnly = readPlan({ title: 'Nested todos', status: 'review' }, ids, done);
  assert.equal(statusOnly.waves[0]!.todos[0]!.completedAt, done.waves[0]!.todos[0]!.completedAt);
});

// ---- Parent progress from children ----------------------------------------------------------

test('the parent progress count is built from its plan todos (merged = done)', () => {
  const p = plan([{ status: 'merged' }, { status: 'merged' }, { status: 'merged' }, { status: 'running' }, { status: 'review' }]);
  assert.deepEqual(items.itemProgress(p), { done: 3, total: 5 });
});

test('with no todos, progress counts its live Workers; with neither it is 0/0', () => {
  assert.deepEqual(items.itemProgress(null, [{ status: 'done' }, { status: 'working' }]), { done: 1, total: 2 });
  assert.deepEqual(items.itemProgress(plan([]), []), { done: 0, total: 0 });
  // Todos win over Workers.
  assert.deepEqual(items.itemProgress(plan([{ status: 'queued' }]), [{ status: 'done' }]), { done: 0, total: 1 });
});

// ---- Project completion, recorded once --------------------------------------------------------

test('a live Project is completed once: repeat syncs keep the first completedAt', () => {
  const o = orch({ id: 'w1:once', plan: plan([{ status: 'merged' }], 'done') });
  const first = items.syncProjectItem(o);
  assert.equal(typeof first.completedAt, 'number');
  const again = items.markCompleted(o.id, o.workspaceId, first.completedAt! + 99_999);
  assert.equal(again.completedAt, first.completedAt);
  assert.equal(items.syncProjectItem(o).completedAt, first.completedAt);
  assert.deepEqual(items.syncProjectItem(o).progress, { done: 1, total: 1 });
});

test('a turn ending is not done; working again clears a recorded completion', () => {
  assert.equal(items.isProjectDone(orch({ status: 'done', phase: 'idle' })), false);
  assert.equal(items.isProjectDone(orch({ phase: 'working', plan: plan([], 'done') })), false);
  assert.equal(items.isProjectDone(orch({ verdict: { verdict: 'run-done' } as Orchestrator['verdict'] })), true);

  const o = orch({ id: 'w1:again', plan: plan([], 'done') });
  assert.notEqual(items.syncProjectItem(o).completedAt, null);
  // Idle with the plan no longer done: the completion stays (no flicker).
  assert.notEqual(items.syncProjectItem({ ...o, plan: plan([], 'running') }).completedAt, null);
  // Working again: cleared.
  assert.equal(items.syncProjectItem({ ...o, plan: plan([], 'running'), phase: 'working' }).completedAt, null);
});

// ---- Archive / unarchive; done items stay until archived ------------------------------------

test('archive and unarchive: archivedAt is set once, restore clears it and keeps completedAt', () => {
  const id = 'w1:arch';
  items.markCompleted(id, 'w1', 5000);
  const a = items.archiveItem(id, 'w1', 6000);
  assert.deepEqual({ ...a, startedAt: 0 }, { startedAt: 0, completedAt: 5000, archivedAt: 6000 });
  assert.equal(items.archiveItem(id, 'w1', 7000).archivedAt, 6000);
  assert.deepEqual({ ...items.unarchiveItem(id), startedAt: 0 }, { startedAt: 0, completedAt: 5000, archivedAt: null });
  assert.equal(items.archiveItem(id, 'w1', 8000).archivedAt, 8000);
});

test('a done live Project stays in the list (never archived by itself) until you archive it', () => {
  const o = orch({ id: 'w1:stay', plan: plan([{ status: 'merged' }], 'done') });
  for (let i = 0; i < 3; i++) assert.equal(items.syncProjectItem(o).archivedAt, null);
  items.archiveItem(o.id, o.workspaceId);
  assert.equal(typeof items.syncProjectItem(o).archivedAt, 'number');
});

test('a closed (auto-closed, delivered) Session stays in the list, done, until archived; then it lists as archived', () => {
  const base: Omit<ClosedSession, 'id' | 'closedAt'> = {
    workspaceId: 'w2', name: 'feat x', orchestratorId: 'w2:t1', agentKind: 'claude', agentSessionId: null, cwd: '/tmp/x',
    branch: 'feat/x', isWorktree: true, worktreeKept: false, kept: [], requestId: null, kind: 'feature', prs: [], reason: 'PR merged', auto: true,
  };
  recordClosed(base);
  let [c] = listClosed('w2');
  assert.equal(c!.orchestratorId, 'w2:t1');
  assert.equal(c!.completedAt, c!.closedAt);
  assert.equal(c!.archivedAt, null);
  // Still there on later lists.
  [c] = listClosed('w2');
  assert.equal(c!.archivedAt, null);

  items.archiveItem('w2:t1', 'w2', 123);
  [c] = listClosed('w2');
  assert.equal(c!.archivedAt, 123);
  assert.equal(c!.completedAt, c!.closedAt);

  items.unarchiveItem('w2:t1');
  [c] = listClosed('w2');
  assert.equal(c!.archivedAt, null);
});

test('a live Project gets startedAt at first sight and keeps it', async () => {
  const o = orch({ id: 'w1:t77' });
  const before = Date.now();
  const first = items.syncProjectItem(o);
  assert.ok(first.startedAt !== null && first.startedAt >= before);
  await new Promise((r) => setTimeout(r, 5));
  assert.equal(items.syncProjectItem(o).startedAt, first.startedAt);
});

test('done closed items are always listed; archived ones are capped by the limit', () => {
  for (let i = 0; i < 4; i++) {
    recordClosed({
      workspaceId: 'w3', name: `s${i}`, orchestratorId: `w3:t${i}`, agentKind: 'claude', agentSessionId: null, cwd: '/tmp', branch: null,
      isWorktree: false, worktreeKept: false, kept: [], requestId: null, kind: null, prs: [], reason: 'done', auto: false,
    });
  }
  items.archiveItem('w3:t0', 'w3');
  items.archiveItem('w3:t1', 'w3');
  const listed = listClosed('w3', 1);
  assert.equal(listed.filter((c) => !c.archivedAt).length, 2);
  assert.equal(listed.filter((c) => c.archivedAt).length, 1);
  db.close();
});
