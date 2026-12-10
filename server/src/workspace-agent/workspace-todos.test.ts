import assert from 'node:assert/strict';
import { test } from 'node:test';
import type { AttentionItem, Orchestrator, SessionPr, SessionTodo } from '@shephrd/shared';
import { buildWorkspaceTodos, prInTitle } from './workspace-todos.ts';

const todo = (id: string, status: SessionTodo['status'], createdAt: number, title = id): SessionTodo => ({
  id, title, status, declinedReason: null, parentId: null, addedBy: 'agent', log: [], createdAt, updatedAt: createdAt, completedAt: status === 'done' ? createdAt + 5 : null,
});
const orch = (id: string, todos: SessionTodo[], extra: Partial<Orchestrator> = {}) => ({ id, name: `Session ${id}`, level: 'project', todos, ...extra }) as unknown as Orchestrator;
const pr = (number: number, orchestratorId: string | null, state: SessionPr['state'] = 'open'): SessionPr =>
  ({ url: `https://github.com/o/r/pull/${number}`, number, state, checks: 'failing', session: { orchestratorId, name: 'x', requestId: null } }) as unknown as SessionPr;
const card = (id: string, at: number, orchestratorId: string | null = null): AttentionItem => ({ id, kind: 'pr', title: `Merge ${id}`, at, orchestratorId, pr: null }) as unknown as AttentionItem;

test('groups open todos by Session, in progress first, newest Session first, done folded', () => {
  const out = buildWorkspaceTodos('w', [
    orch('old', [todo('s1', 'pending', 100), todo('s2', 'in_progress', 101)]),
    orch('new', [todo('s1', 'done', 500), todo('s2', 'pending', 501)]),
  ], [], []);
  assert.deepEqual(out.sessions.map((g) => g.orchestratorId), ['new', 'old']);
  assert.deepEqual(out.sessions[1]!.items.map((i) => i.id), ['s2', 's1']);
  assert.deepEqual(out.sessions[0]!.done.map((i) => i.id), ['s1']);
});

test('leaves out the Workspace agent, archived Sessions, declined items and empty lists', () => {
  const out = buildWorkspaceTodos('w', [
    orch('ws', [todo('s1', 'pending', 1)], { level: 'workspace' }),
    orch('arch', [todo('s1', 'pending', 1)], { archivedAt: 9 }),
    orch('none', []),
    orch('dec', [todo('s1', 'declined', 1)]),
  ], [], []);
  assert.deepEqual(out.sessions, []);
});

test('a todo naming #N or a PR link gets that PR; the group lists its own PRs', () => {
  const prs = [pr(12, 'a'), pr(13, 'b', 'merged')];
  const out = buildWorkspaceTodos('w', [orch('a', [todo('s1', 'pending', 1, 'Fix review on #13'), todo('s2', 'pending', 2, 'see https://github.com/o/r/pull/12'), todo('s3', 'pending', 3, 'issue#99 or #7')])], prs, []);
  const g = out.sessions[0]!;
  assert.deepEqual(g.prs.map((p) => p.number), [12]);
  assert.deepEqual(g.items.map((i) => i.pr?.number ?? null), [13, 12, null]);
  assert.equal(g.items[0]!.pr?.state, 'merged');
  assert.equal(prInTitle('no ref', [], []), null);
});

test('Needs-you cards come through by id, newest first', () => {
  const out = buildWorkspaceTodos('w', [], [], [card('a', 1), card('b', 9)]);
  assert.deepEqual(out.needsYou.map((n) => n.id), ['b', 'a']);
});
