import assert from 'node:assert/strict';
import { test } from 'node:test';
import type { ProjectPlan, SpawnedAgent, Todo, Wave } from '@shephrd/shared';
import { livePlan, titleNames } from './plan-live.ts';

const todo = (id: string, o: Partial<Todo> = {}): Todo => ({ id, title: `Todo ${id}`, detail: null, status: 'queued', tag: null, assignee: null, paneId: null, pr: null, meta: null, ...o });
const wave = (n: number, todos: Todo[], o: Partial<Wave> = {}): Wave => ({ n, summary: '', status: 'queued', note: null, todos, ...o });
const plan = (waves: Wave[]): ProjectPlan => ({ orchestratorId: 'w:t1', workspaceId: 'w', title: 'P', status: 'running', branch: null, prd: null, prdUrl: null, waves, pullRequests: [], finalPr: null, startedAt: 1, updatedAt: 1 });
const worker = (paneId: string, o: Partial<SpawnedAgent> = {}): SpawnedAgent => ({ paneId, workspaceId: 'w', kind: 'claude', harness: 'claude', role: 'task', status: 'working', topic: '', runner: 'local', ...o });
const todos = (p: ProjectPlan) => p.waves.flatMap((w) => w.todos);

test('no Workers: the plan comes back untouched', () => {
  const p = plan([wave(1, [todo('T1')])]);
  assert.equal(livePlan(p, []), p);
});

test('an explicit todoId binds: queued lifts to running, pane and assignee fill in, the wave runs', () => {
  const p = livePlan(plan([wave(1, [todo('T1'), todo('T2')])]), [worker('p9', { todoId: 'T2' })]);
  const [t1, t2] = todos(p);
  assert.equal(t1!.status, 'queued');
  assert.equal(t2!.status, 'running');
  assert.equal(t2!.paneId, 'p9');
  assert.equal(t2!.assignee, 'Claude Code');
  assert.equal(p.waves[0]!.status, 'running');
});

test('a blocked Worker shows its todo blocked; a box says Instabox', () => {
  const [t] = todos(livePlan(plan([wave(1, [todo('T1')])]), [worker('p1', { todoId: 'T1', status: 'blocked', runner: 'cloud', box: 'b1' })]));
  assert.equal(t!.status, 'blocked');
  assert.equal(t!.assignee, 'Claude Code · Instabox');
});

test('never downgrades or overrides what the agent reported', () => {
  const p = livePlan(plan([wave(1, [todo('T1', { status: 'review', assignee: 'OpenCode' }), todo('T2', { status: 'merged' }), todo('T3', { status: 'failed' })], { status: 'merged' })]), [
    worker('a', { todoId: 'T1' }),
    worker('b', { todoId: 'T2' }),
    worker('c', { todoId: 'T3' }),
  ]);
  assert.deepEqual(todos(p).map((t) => t.status), ['review', 'merged', 'failed']);
  assert.equal(todos(p)[0]!.assignee, 'OpenCode');
  assert.equal(p.waves[0]!.status, 'merged');
});

test('a reported paneId binds its Worker', () => {
  const [t] = todos(livePlan(plan([wave(1, [todo('T1', { paneId: 'p3' })])]), [worker('p3')]));
  assert.equal(t!.status, 'running');
});

test('title fallback: only Workers with no todoId, the id as a whole leading word', () => {
  const p = livePlan(plan([wave(1, [todo('T1'), todo('T2')])]), [worker('x', { title: 'T2: Mac rows' }), worker('y', { title: 'T20 other' })]);
  assert.deepEqual(todos(p).map((t) => [t.status, t.paneId]), [['queued', null], ['running', 'x']]);
});

test('title fallback never overrides an explicit binding', () => {
  // y is explicitly T1's; x's title also names T1 but T1 is taken, and y's title naming T2 is ignored (it has a todoId).
  const p = livePlan(plan([wave(1, [todo('T1'), todo('T2')])]), [worker('x', { title: 'T1 rows' }), worker('y', { todoId: 'T1', title: 'T2 rows' })]);
  assert.deepEqual(todos(p).map((t) => t.paneId), ['y', null]);
});

test('one Worker binds one todo', () => {
  const p = livePlan(plan([wave(1, [todo('T1'), todo('T1b')]), wave(2, [todo('T1')])]), [worker('x', { todoId: 'T1' })]);
  assert.equal(todos(p).filter((t) => t.paneId === 'x').length, 1);
  assert.equal(p.waves[1]!.status, 'queued');
});

test('planners are not owners unless spawned for a todo', () => {
  const [t] = todos(livePlan(plan([wave(1, [todo('T1')])]), [worker('x', { role: 'planner', title: 'T1 plan' })]));
  assert.equal(t!.status, 'queued');
});

test('titleNames', () => {
  assert.equal(titleNames('T2 rows', 't2'), true);
  assert.equal(titleNames('t2: rows', 'T2'), true);
  assert.equal(titleNames('T2', 'T2'), true);
  assert.equal(titleNames('T20 rows', 'T2'), false);
  assert.equal(titleNames('Fix T2', 'T2'), false);
  assert.equal(titleNames('CAP-331 share links', 'CAP-331'), true);
});
