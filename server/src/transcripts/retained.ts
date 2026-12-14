import { db } from '../store/db.ts';

/**
 * Where each pane's conversation was read from, kept after the pane leaves the fleet (a finished Session's tab closing,
 * its worktree going, herdr restarting without it). The messages stay in the harness's own file; this is only the
 * pointer, so `Fleet.content` can still serve them for a pane herdr no longer lists (`GET /agents/:paneId/content`).
 */
export interface RetainedPane {
  kind: string;
  sessionId: string | null;
  cwd: string;
}

db.exec(`
  CREATE TABLE IF NOT EXISTS retained_panes (
    pane_id TEXT PRIMARY KEY,
    kind TEXT NOT NULL,
    session_id TEXT,
    cwd TEXT NOT NULL,
    at INTEGER NOT NULL
  );
`);

const seen = new Map<string, string>();

/** Remember where `paneId`'s transcript lives. Cheap to call on every poll: an unchanged pointer writes nothing. */
export function retainPane(paneId: string, pane: RetainedPane): void {
  const key = `${pane.kind}\0${pane.sessionId ?? ''}\0${pane.cwd}`;
  if (seen.get(paneId) === key) return;
  db.prepare(
    `INSERT INTO retained_panes (pane_id, kind, session_id, cwd, at) VALUES (?, ?, ?, ?, ?)
     ON CONFLICT(pane_id) DO UPDATE SET kind = excluded.kind, session_id = excluded.session_id, cwd = excluded.cwd, at = excluded.at`,
  ).run(paneId, pane.kind, pane.sessionId, pane.cwd, Date.now());
  seen.set(paneId, key);
}

export function retainedPane(paneId: string): RetainedPane | null {
  const row = db.prepare(`SELECT kind, session_id, cwd FROM retained_panes WHERE pane_id = ?`).get(paneId) as { kind: string; session_id: string | null; cwd: string } | undefined;
  return row ? { kind: row.kind, sessionId: row.session_id, cwd: row.cwd } : null;
}
