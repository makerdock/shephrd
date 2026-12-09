import assert from 'node:assert/strict';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import type { SessionTodo } from '@shephrd/shared';

// A throwaway shephrd.db: the store opens it on import.
process.env.SHEPHRD_DATA_DIR = mkdtempSync(path.join(tmpdir(), 'shephrd-test-'));
const t = await import('./session-todos.ts');

const seed = (titles: string[], by: 'agent' | 'orchestrator' | 'user' = 'agent'): SessionTodo[] => t.addTodos([], { titles }, by, 1000).list;

test('add: ids count up, never reuse, and record who added', () => {
  let list = seed(['one', 'two']);
  assert.deepEqual(list.map((x) => x.id), ['s1', 's2']);
  assert.equal(list[0]!.status, 'pending');
  list = t.addTodos(list, { title: 'three' }, 'user', 2000).list;
  assert.equal(list[2]!.addedBy, 'user');
  assert.throws(() => t.addTodos(list, { title: '  ' }, 'agent'), t.TodoError);
});

test('add: a subtask goes under an open top-level item only', () => {
  let list = seed(['a']);
  list = t.addTodos(list, { title: 'a1', parent: 's1' }, 'agent').list;
  assert.equal(list[1]!.parentId, 's1');
  assert.throws(() => t.addTodos(list, { title: 'deep', parent: 's2' }, 'agent'), /one level/);
  assert.throws(() => t.addTodos(list, { title: 'x', parent: 's9' }, 'agent'), /no todo/);
});

test('update: done stamps completedAt, reopening clears it, a parent waits for its subtasks', () => {
  let list = t.splitTodo(seed(['a']), { id: 's1', titles: ['x', 'y'] }, 'agent', 2000).list;
  assert.equal(list[0]!.status, 'in_progress');
  assert.throws(() => t.updateTodo(list, { id: 's1', status: 'done' }, 'agent'), /open subtasks/);
  list = t.updateTodo(list, { id: 's2', status: 'done', note: 'did it' }, 'agent', 3000).list;
  list = t.declineTodo(list, { id: 's3', reason: 'out of scope' }, 'agent', 3500).list;
  const done = t.updateTodo(list, { id: 's1', status: 'done', subtask: 's2', note: 's2 wrote the migration' }, 'agent', 4000);
  assert.equal(done.todo.completedAt, 4000);
  assert.deepEqual(done.todo.log.map((l) => [l.subtaskId, l.text]), [['s2', 's2 wrote the migration']]);
  const reopened = t.updateTodo(done.list, { id: 's1', status: 'in_progress' }, 'agent', 5000).todo;
  assert.equal(reopened.completedAt, null);
});

test('update: naming a subtask needs a note and a real child; declined is only through decline', () => {
  const list = t.splitTodo(seed(['a', 'b']), { id: 's1', titles: ['x'] }, 'agent').list;
  assert.throws(() => t.updateTodo(list, { id: 's1', subtask: 's3' }, 'agent'), /note/);
  assert.throws(() => t.updateTodo(list, { id: 's1', subtask: 's2', note: 'n' }, 'agent'), /not a subtask/);
  assert.throws(() => t.updateTodo(list, { id: 's2', status: 'declined' }, 'agent'), /todo_decline/);
  assert.throws(() => t.updateTodo(list, { id: 's2', status: 'nope' }, 'agent'), /status must be/);
});

test('decline: needs a reason, keeps it, cascades to open subtasks, and reopening drops it', () => {
  let list = t.splitTodo(seed(['a']), { id: 's1', titles: ['x', 'y'] }, 'agent').list;
  list = t.updateTodo(list, { id: 's2', status: 'done' }, 'agent').list;
  assert.throws(() => t.declineTodo(list, { id: 's1', reason: '' }, 'agent'), /reason is required/);
  list = t.declineTodo(list, { id: 's1', reason: 'the user dropped it' }, 'orchestrator', 9000).list;
  assert.deepEqual(list.map((x) => x.status), ['declined', 'done', 'declined']);
  assert.equal(list[2]!.declinedReason, 'the user dropped it');
  assert.equal(list[0]!.log.at(-1)!.by, 'orchestrator');
  const back = t.updateTodo(list, { id: 's1', status: 'pending' }, 'agent').todo;
  assert.equal(back.declinedReason, null);
});

test('unfinishedMessage: only pending / in_progress items block a report', () => {
  let list = seed(['a', 'b']);
  assert.match(t.unfinishedMessage(list)!, /2 unfinished items/);
  list = t.updateTodo(list, { id: 's1', status: 'done' }, 'agent').list;
  list = t.declineTodo(list, { id: 's2', reason: 'no' }, 'agent').list;
  assert.equal(t.unfinishedMessage(list), null);
  assert.equal(t.unfinishedMessage([]), null);
});

test('store: saves and reads a list by tab id', () => {
  t.saveTodos('w1:t1', seed(['a']));
  assert.equal(t.getTodos('w1:t1')[0]!.title, 'a');
  assert.deepEqual(t.getTodos('w1:none'), []);
  const live = t.todosFor(['w1:t1', 'w1:none']);
  assert.deepEqual([...live.keys()], ['w1:t1'], 'only the tabs asked for, and only those with a list');
});

test('add: an empty `titles` falls back to `title`', () => {
  const out = t.addTodos([], { title: 'X', titles: [] }, 'agent');
  assert.deepEqual(out.added.map((x) => x.title), ['X']);
  assert.throws(() => t.addTodos([], { titles: [] }, 'agent'), /title is required/);
});

test('an item’s log keeps its latest lines only', () => {
  let list = seed(['a']);
  for (let i = 0; i < t.LOG_MAX + 5; i++) list = t.updateTodo(list, { id: 's1', note: `note ${i}` }, 'agent').list;
  assert.equal(list[0]!.log.length, t.LOG_MAX);
  assert.equal(list[0]!.log.at(-1)!.text, `note ${t.LOG_MAX + 4}`);
  assert.equal(list[0]!.log[0]!.text, 'note 5');
  list = t.declineTodo(list, { id: 's1', reason: 'no' }, 'agent').list;
  assert.equal(list[0]!.log.length, t.LOG_MAX);
  assert.equal(list[0]!.log.at(-1)!.text, 'Declined: no');
});

test('store: a reopened Session’s new tab gets the closed tab’s list, once', () => {
  t.saveTodos('w2:t1', seed(['a', 'b']));
  assert.equal(t.carryTodos('w2:t1', 'w2:t9'), true);
  assert.deepEqual(t.getTodos('w2:t9').map((x) => x.title), ['a', 'b']);
  assert.equal(t.getTodos('w2:t1').length, 2, 'the closed tab keeps its row');
  // Never over a list the new tab already has, and nothing to carry from a tab with no list (or onto itself).
  t.saveTodos('w2:t9', seed(['c']));
  assert.equal(t.carryTodos('w2:t1', 'w2:t9'), false);
  assert.equal(t.getTodos('w2:t9')[0]!.title, 'c');
  assert.equal(t.carryTodos('w2:none', 'w2:t10'), false);
  assert.equal(t.carryTodos('w2:t1', 'w2:t1'), false);
});
