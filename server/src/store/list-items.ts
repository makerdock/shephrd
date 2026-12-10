import type { ClosedSession, ListItemFields, Orchestrator, ProjectPlan, SpawnedAgent } from '@shephrd/shared';
import { db } from './db.ts';

/**
 * Each Project or Session as an item of its Workspace's todo list (the right column of the Workspace agent tab), keyed
 * by tab id so it outlives the tab. Two times per item:
 *
 * - `completed_at`: when it became done. Recorded once (a repeat "done" keeps the first time); cleared only if it
 *   starts working again or needs you again. Closing a Project or Session counts as done.
 * - `archived_at`: when you archived it. A done item stays in the list, checked, until then. Restoring clears it.
 *
 * Closing a tab never archives its item: the agent can go away automatically once its work is delivered, but the row
 * stays until you archive it.
 */

/** True on the first run with this table: Projects closed before it existed go straight to Archived (archive.ts). */
export const listItemsIsNew = !db.prepare(`SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'list_items'`).get();

db.exec(`
  CREATE TABLE IF NOT EXISTS list_items (
    orchestrator_id TEXT PRIMARY KEY,
    workspace_id TEXT NOT NULL,
    completed_at INTEGER,
    archived_at INTEGER,
    started_at INTEGER
  );
  CREATE INDEX IF NOT EXISTS list_items_ws ON list_items (workspace_id);
`);
// A table from before `started_at`.
if (!(db.prepare(`PRAGMA table_info(list_items)`).all() as { name: string }[]).some((c) => c.name === 'started_at')) {
  db.exec(`ALTER TABLE list_items ADD COLUMN started_at INTEGER`);
}

export interface ItemTimes {
  /** When the item was first seen: a Session's start as far as Shephrd knows (it is only seen once its tab exists). */
  startedAt: number | null;
  completedAt: number | null;
  archivedAt: number | null;
}

const read = db.prepare(`SELECT started_at, completed_at, archived_at FROM list_items WHERE orchestrator_id = ?`);
const ensure = db.prepare(`INSERT INTO list_items (orchestrator_id, workspace_id, started_at) VALUES (?, ?, ?) ON CONFLICT (orchestrator_id) DO NOTHING`);
const setCompleted = db.prepare(`UPDATE list_items SET completed_at = ? WHERE orchestrator_id = ? AND completed_at IS NULL`);
const unsetCompleted = db.prepare(`UPDATE list_items SET completed_at = NULL, archived_at = NULL WHERE orchestrator_id = ?`);
const setArchived = db.prepare(`UPDATE list_items SET archived_at = ? WHERE orchestrator_id = ? AND archived_at IS NULL`);
const unsetArchived = db.prepare(`UPDATE list_items SET archived_at = NULL WHERE orchestrator_id = ?`);

export function itemTimes(orchestratorId: string): ItemTimes {
  const row = read.get(orchestratorId) as { started_at: number | null; completed_at: number | null; archived_at: number | null } | undefined;
  return { startedAt: row?.started_at ?? null, completedAt: row?.completed_at ?? null, archivedAt: row?.archived_at ?? null };
}

/** It became done. The first time wins: repeats keep the recorded `completedAt`. */
export function markCompleted(orchestratorId: string, workspaceId: string, at = Date.now()): ItemTimes {
  ensure.run(orchestratorId, workspaceId, Date.now());
  setCompleted.run(at, orchestratorId);
  return itemTimes(orchestratorId);
}

/** It started working again (or needs you again): no longer done, and back in the list if it was archived. */
export function reopenItem(orchestratorId: string): ItemTimes {
  unsetCompleted.run(orchestratorId);
  return itemTimes(orchestratorId);
}

/** Move it to the Archived section. Archiving twice keeps the first time. */
export function archiveItem(orchestratorId: string, workspaceId: string, at = Date.now()): ItemTimes {
  ensure.run(orchestratorId, workspaceId, Date.now());
  setArchived.run(at, orchestratorId);
  return itemTimes(orchestratorId);
}

/** Restore it from the Archived section; it keeps its `completedAt`. */
export function unarchiveItem(orchestratorId: string): ItemTimes {
  unsetArchived.run(orchestratorId);
  return itemTimes(orchestratorId);
}

// ---- Pure rules (unit-tested in list-items.test.ts) ------------------------------------------

/**
 * The parent's progress, built from its children: its plan's todos (merged = done) when it reported any, else its
 * live Workers (a Worker whose status is `done` = done).
 */
export function itemProgress(plan: ProjectPlan | null | undefined, workers: Pick<SpawnedAgent, 'status'>[] = []): { done: number; total: number } {
  const todos = plan?.waves.flatMap((w) => w.todos) ?? [];
  if (todos.length) return { done: todos.filter((t) => t.status === 'merged').length, total: todos.length };
  return { done: workers.filter((w) => w.status === 'done').length, total: workers.length };
}

/**
 * Whether a live Project is done for the list: not working or waiting on you, and its plan says `done` (or its final
 * PR merged) or its latest Status check judged the run done. A turn ending (herdr `done`/`idle`) is not enough.
 */
export function isProjectDone(o: Pick<Orchestrator, 'phase' | 'needsYou' | 'plan' | 'verdict'>): boolean {
  if (o.needsYou || o.phase === 'working' || o.phase === 'needs-you' || o.phase === 'handed-off') return false;
  if (o.plan?.status === 'done' || o.plan?.finalPr?.state === 'merged') return true;
  return o.verdict?.verdict === 'run-done';
}

/** Whether it is active again, so a recorded completion no longer holds. */
export function isActiveAgain(o: Pick<Orchestrator, 'phase' | 'needsYou'>): boolean {
  return o.needsYou || o.phase === 'working' || o.phase === 'needs-you';
}

/** The list item a live Project shows: records or clears its completion, then returns its fields. */
export function syncProjectItem(o: Orchestrator): Required<ListItemFields> {
  // First sight is its start (kept on every later sync).
  ensure.run(o.id, o.workspaceId, Date.now());
  let times = itemTimes(o.id);
  if (isProjectDone(o)) times = markCompleted(o.id, o.workspaceId);
  else if (times.completedAt !== null && isActiveAgain(o)) times = reopenItem(o.id);
  return { ...times, progress: itemProgress(o.plan, o.spawned) };
}

/** A closed Project or Session as a list item: closing counts as done (at `closedAt` unless it was done earlier). */
export function closedItem(c: ClosedSession, plan: ProjectPlan | null): ClosedSession {
  const times = markCompleted(c.orchestratorId, c.workspaceId, c.closedAt);
  return { ...c, ...times, plan, progress: itemProgress(plan) };
}
