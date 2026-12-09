import type { SessionTodo, SessionTodoAuthor, SessionTodoStatus } from '@shephrd/shared';
import { db, parseJson } from './db.ts';

/**
 * A Session's living todo list, one row per Orchestrator (herdr tab id), kept after the tab closes (a reopened Session's
 * new tab gets a copy: `carryTodos`). The `todo_*` MCP
 * tools (http/mcp-routes.ts) call the pure functions below: each takes the current list and returns the next one, so
 * the rules (a decline needs a reason, a parent is done only when its subtasks are settled) are testable without a db.
 */

db.exec(`
  CREATE TABLE IF NOT EXISTS session_todos (
    orchestrator_id TEXT PRIMARY KEY,
    json TEXT NOT NULL,
    updated_at INTEGER NOT NULL
  );
`);

const upsert = db.prepare(
  `INSERT INTO session_todos (orchestrator_id, json, updated_at) VALUES (?, ?, ?)
   ON CONFLICT (orchestrator_id) DO UPDATE SET json = excluded.json, updated_at = excluded.updated_at`,
);
const byId = db.prepare(`SELECT json FROM session_todos WHERE orchestrator_id = ?`);

export function getTodos(orchestratorId: string): SessionTodo[] {
  const row = byId.get(orchestratorId) as { json: string } | undefined;
  return row ? parseJson<SessionTodo[]>(row.json) : [];
}

export function saveTodos(orchestratorId: string, todos: SessionTodo[]): SessionTodo[] {
  upsert.run(orchestratorId, JSON.stringify(todos), Date.now());
  return todos;
}

/** The lists of these tabs (the live ones, for `/state`): a closed tab's row stays in the table and is not read. */
export function todosFor(orchestratorIds: Iterable<string>): Map<string, SessionTodo[]> {
  const out = new Map<string, SessionTodo[]>();
  for (const id of orchestratorIds) {
    const row = byId.get(id) as { json: string } | undefined;
    if (row) out.set(id, parseJson<SessionTodo[]>(row.json));
  }
  return out;
}

/**
 * A reopened Session is a new tab with a new id (workspace-agent/archive.ts `reopenSession`): its list is copied from
 * the closed tab's row, so open items still show and still hold back a delivered / done report. Nothing is copied
 * when the closed tab had no list, or the new tab already has one. The closed tab's row is kept.
 */
export function carryTodos(fromOrchestratorId: string, toOrchestratorId: string): boolean {
  if (fromOrchestratorId === toOrchestratorId) return false;
  const row = byId.get(fromOrchestratorId) as { json: string } | undefined;
  if (!row || byId.get(toOrchestratorId)) return false;
  upsert.run(toOrchestratorId, row.json, Date.now());
  return true;
}

// ---- Rules -------------------------------------------------------------------------

export class TodoError extends Error {
  status: number;
  constructor(message: string, status = 400) {
    super(message);
    this.status = status;
  }
}

export const MAX_TODOS = 200;
const TITLE_MAX = 200;
const TEXT_MAX = 1000;
/** An item's log keeps its latest lines only: a chatty agent can't grow one row (and `/state`) without bound. */
export const LOG_MAX = 50;
const capLog = (log: SessionTodo['log']): SessionTodo['log'] => (log.length > LOG_MAX ? log.slice(-LOG_MAX) : log);
const STATUSES = new Set<SessionTodoStatus>(['pending', 'in_progress', 'done', 'declined']);
const OPEN = new Set<SessionTodoStatus>(['pending', 'in_progress']);

export const isOpen = (t: SessionTodo) => OPEN.has(t.status);

const text = (v: unknown, what: string, max: number): string => {
  if (typeof v !== 'string' || !v.trim()) throw new TodoError(`${what} is required`);
  return v.trim().slice(0, max);
};
const optText = (v: unknown, max: number): string | null => (typeof v === 'string' && v.trim() ? v.trim().slice(0, max) : null);

/** `s<n>`, one past the highest ever used in this list (ids are never reused, so a log line's subtask id stays true). */
function nextId(list: SessionTodo[]): string {
  const max = list.reduce((m, t) => Math.max(m, Number(/^s(\d+)$/.exec(t.id)?.[1] ?? 0)), 0);
  return `s${max + 1}`;
}

function find(list: SessionTodo[], id: unknown): SessionTodo {
  const t = typeof id === 'string' ? list.find((x) => x.id === id.trim()) : undefined;
  if (!t) throw new TodoError(`no todo ${typeof id === 'string' ? `“${id}”` : '(id missing)'}: call todo_list for the ids`, 404);
  return t;
}

const newTodo = (list: SessionTodo[], title: string, by: SessionTodoAuthor, parentId: string | null, now: number): SessionTodo => ({
  id: nextId(list),
  title,
  status: 'pending',
  declinedReason: null,
  parentId,
  addedBy: by,
  log: [],
  createdAt: now,
  updatedAt: now,
  completedAt: null,
});

/** Add one item, or several at once (`titles`, the first write of a list); `parent` makes them subtasks. */
export function addTodos(list: SessionTodo[], input: { title?: unknown; titles?: unknown; parent?: unknown }, by: SessionTodoAuthor, now = Date.now()): { list: SessionTodo[]; added: SessionTodo[] } {
  // `titles` only when it holds something: `{title, titles: []}` is one item, not "title is required".
  const titles = Array.isArray(input.titles) && input.titles.length ? input.titles.map((t) => text(t, 'title', TITLE_MAX)) : [text(input.title, 'title', TITLE_MAX)];
  let parentId: string | null = null;
  if (input.parent !== undefined && input.parent !== null) {
    const p = find(list, input.parent);
    if (p.parentId) throw new TodoError(`${p.id} is itself a subtask: subtasks go one level deep, add it under ${p.parentId}`);
    if (!isOpen(p)) throw new TodoError(`${p.id} is ${p.status}: reopen it with todo_update before adding subtasks`);
    parentId = p.id;
  }
  if (list.length + titles.length > MAX_TODOS) throw new TodoError(`a Session's list holds at most ${MAX_TODOS} items`);
  let next = list;
  const added: SessionTodo[] = [];
  for (const title of titles) {
    const t = newTodo(next, title, by, parentId, now);
    added.push(t);
    next = [...next, t];
  }
  return { list: next, added };
}

/**
 * Change an item: `status`, a `note` (appended to its log) and, with the note, the `subtask` that did the work. A parent
 * can't be marked `done` while a subtask is still open. Declining goes through `declineTodo`; an item that is declined
 * or done can be reopened (`pending` / `in_progress`), which clears its reason.
 */
export function updateTodo(list: SessionTodo[], input: { id?: unknown; status?: unknown; note?: unknown; subtask?: unknown; title?: unknown }, by: SessionTodoAuthor, now = Date.now()): { list: SessionTodo[]; todo: SessionTodo } {
  const cur = find(list, input.id);
  const status = input.status === undefined ? cur.status : (input.status as SessionTodoStatus);
  if (!STATUSES.has(status)) throw new TodoError('status must be pending, in_progress, done or declined (declining: use todo_decline, it needs a reason)');
  if (status === 'declined' && cur.status !== 'declined') throw new TodoError('use todo_decline to decline an item: it needs a written reason');
  const note = optText(input.note, TEXT_MAX);
  let subtaskId: string | null = null;
  if (input.subtask !== undefined && input.subtask !== null) {
    const s = find(list, input.subtask);
    if (s.parentId !== cur.id) throw new TodoError(`${s.id} is not a subtask of ${cur.id}`);
    subtaskId = s.id;
    if (!note) throw new TodoError('subtask names who did the work: add a note saying what it did');
  }
  if (status === 'done') {
    const open = list.filter((t) => t.parentId === cur.id && isOpen(t));
    if (open.length) throw new TodoError(`${cur.id} still has open subtasks (${open.map((t) => t.id).join(', ')}): finish or decline them first`);
  }
  const settled = status === 'done' || status === 'declined';
  const title = input.title === undefined ? cur.title : text(input.title, 'title', TITLE_MAX);
  const todo: SessionTodo = {
    ...cur,
    title,
    status,
    declinedReason: status === 'declined' ? cur.declinedReason : null,
    log: note ? capLog([...cur.log, { at: now, by, text: note, subtaskId }]) : cur.log,
    updatedAt: now,
    completedAt: settled ? (cur.completedAt ?? now) : null,
  };
  return { list: list.map((t) => (t.id === cur.id ? todo : t)), todo };
}

/** Decline an item with a written reason; its open subtasks are declined with it (same reason). */
export function declineTodo(list: SessionTodo[], input: { id?: unknown; reason?: unknown }, by: SessionTodoAuthor, now = Date.now()): { list: SessionTodo[]; todo: SessionTodo } {
  const cur = find(list, input.id);
  const reason = optText(input.reason, TEXT_MAX);
  if (!reason) throw new TodoError('reason is required: say why it is not being done (an item is never dropped silently)');
  const decline = (t: SessionTodo): SessionTodo => ({
    ...t,
    status: 'declined',
    declinedReason: reason,
    log: capLog([...t.log, { at: now, by, text: `Declined: ${reason}`, subtaskId: null }]),
    updatedAt: now,
    completedAt: now,
  });
  const next = list.map((t) => (t.id === cur.id || (t.parentId === cur.id && isOpen(t)) ? decline(t) : t));
  return { list: next, todo: next.find((t) => t.id === cur.id)! };
}

/** Split an item into subtasks (`titles`, at least one); the parent goes in progress if it was pending. */
export function splitTodo(list: SessionTodo[], input: { id?: unknown; titles?: unknown }, by: SessionTodoAuthor, now = Date.now()): { list: SessionTodo[]; todo: SessionTodo; added: SessionTodo[] } {
  if (!Array.isArray(input.titles) || !input.titles.length) throw new TodoError('titles: at least one subtask title');
  const cur = find(list, input.id);
  const out = addTodos(list, { titles: input.titles, parent: cur.id }, by, now);
  const list2 = cur.status === 'pending' ? out.list.map((t) => (t.id === cur.id ? { ...t, status: 'in_progress' as const, updatedAt: now } : t)) : out.list;
  return { list: list2, todo: list2.find((t) => t.id === cur.id)!, added: out.added };
}

/** The items still `pending` or `in_progress` (a subtask counts; a parent whose subtasks are all settled still counts itself). */
export const openTodos = (list: SessionTodo[]): SessionTodo[] => list.filter(isOpen);

/** What `report_to_workspace` says when a Session reports delivered/done with the list unfinished; null when clear. */
export function unfinishedMessage(list: SessionTodo[]): string | null {
  const open = openTodos(list);
  if (!open.length) return null;
  const shown = open.slice(0, 8).map((t) => `${t.id} “${t.title.slice(0, 60)}” (${t.status})`);
  return `Your todo list still has ${open.length} unfinished item${open.length === 1 ? '' : 's'}: ${shown.join('; ')}${open.length > 8 ? '; …' : ''}. Finish each (todo_update done) or decline it with a reason (todo_decline) before you report delivered or done.`;
}

// ---- The five operations, as the tools call them ------------------------------------

export type TodoOp = 'add' | 'update' | 'decline' | 'split';
export interface TodoChange {
  list: SessionTodo[];
  result: Record<string, unknown>;
  /** One line for the Session's agent when someone else changed its list. */
  note: string;
}

const quoted = (ts: SessionTodo[]) => ts.map((t) => `${t.id} “${t.title}”`).join('; ');

/** Apply one write tool to a list: shared by the `todo_*` MCP routes and the Workspace agent's own tools. */
export function changeTodos(op: TodoOp, list: SessionTodo[], b: Record<string, unknown>, by: SessionTodoAuthor): TodoChange {
  switch (op) {
    case 'add': {
      const out = addTodos(list, b, by);
      return { list: out.list, result: { added: out.added.map((t) => t.id) }, note: `Added to your todo list: ${quoted(out.added)}.` };
    }
    case 'update': {
      const out = updateTodo(list, b, by);
      const note = typeof b.note === 'string' && b.note.trim() ? ` (${b.note.trim().slice(0, 200)})` : '';
      return { list: out.list, result: { todo: out.todo.id, status: out.todo.status }, note: `Todo ${quoted([out.todo])} is now ${out.todo.status}${note}.` };
    }
    case 'decline': {
      const out = declineTodo(list, b, by);
      return { list: out.list, result: { todo: out.todo.id, status: out.todo.status }, note: `Todo ${quoted([out.todo])} was declined: ${out.todo.declinedReason}` };
    }
    case 'split': {
      const out = splitTodo(list, b, by);
      return { list: out.list, result: { todo: out.todo.id, subtasks: out.added.map((t) => t.id) }, note: `Todo ${quoted([out.todo])} was split into: ${quoted(out.added)}.` };
    }
  }
}
