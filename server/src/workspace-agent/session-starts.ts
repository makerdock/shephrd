import { db } from '../store/db.ts';

/**
 * When each Session's tab started, for the Session history (`session-tracker.ts`). A tab has no start time of its own in
 * herdr, so it is written here:
 * - `spawn`: the moment the Workspace agent started it (`sessions.ts`), exact;
 * - `seen`: the first time the tracker saw a tab with no spawn record (a Project opened by hand, or one from before this
 *   table), only an upper bound, so a request's `createdAt` beats it.
 * Rows stay after the tab closes: a closed Session keeps its start.
 */

db.exec(`CREATE TABLE IF NOT EXISTS session_starts (
  orchestrator_id TEXT PRIMARY KEY,
  workspace_id TEXT NOT NULL,
  started_at INTEGER NOT NULL,
  source TEXT NOT NULL
)`);
db.exec(`CREATE INDEX IF NOT EXISTS session_starts_ws ON session_starts (workspace_id)`);

export type StartSource = 'spawn' | 'seen';
export interface SessionStart {
  at: number;
  source: StartSource;
}

/** Per Workspace, what is stored (read once, then kept in step by the writes below). */
const loaded = new Map<string, Map<string, SessionStart>>();

function startsOf(workspaceId: string): Map<string, SessionStart> {
  let m = loaded.get(workspaceId);
  if (!m) {
    const rows = db.prepare(`SELECT orchestrator_id, started_at, source FROM session_starts WHERE workspace_id = ?`).all(workspaceId) as { orchestrator_id: string; started_at: number; source: StartSource }[];
    m = new Map(rows.map((r) => [r.orchestrator_id, { at: r.started_at, source: r.source }]));
    loaded.set(workspaceId, m);
  }
  return m;
}

/** The Workspace agent started this tab now: an exact start, which replaces a `seen` one. */
export function recordSpawn(orchestratorId: string, workspaceId: string, at = Date.now()): void {
  db.prepare(`INSERT OR REPLACE INTO session_starts (orchestrator_id, workspace_id, started_at, source) VALUES (?, ?, ?, 'spawn')`).run(orchestratorId, workspaceId, at);
  startsOf(workspaceId).set(orchestratorId, { at, source: 'spawn' });
}

/** The tracker saw this tab: stored the first time only. Returns what is stored. */
export function noteSeen(orchestratorId: string, workspaceId: string, at = Date.now()): SessionStart {
  const m = startsOf(workspaceId);
  const hit = m.get(orchestratorId);
  if (hit) return hit;
  db.prepare(`INSERT OR IGNORE INTO session_starts (orchestrator_id, workspace_id, started_at, source) VALUES (?, ?, ?, 'seen')`).run(orchestratorId, workspaceId, at);
  const row: SessionStart = { at, source: 'seen' };
  m.set(orchestratorId, row);
  return row;
}

/** A tab's stored start, if any. */
export const sessionStart = (orchestratorId: string, workspaceId: string): SessionStart | undefined => startsOf(workspaceId).get(orchestratorId);

/** Forget the in-memory copy (tests that reset the database). */
export function resetSessionStartsForTest(): void {
  loaded.clear();
}
