import { z } from 'zod';
import type { SchedulerKind, SchedulerRun, SchedulerRunPage, SchedulerRunStatus, SchedulerTrigger } from '@shephrd/shared';
import { db } from '../store/db.ts';

/**
 * The scheduler's run log: one row each time a reminder or routine fires (`reminders.ts`, `routines.ts`). A row is
 * written as `fired` when the run starts and finished (`ok`, `failed`, `cancelled`, `skipped`) when it ends; cancelling
 * the item finishes its open runs as `cancelled`. Each item keeps its newest `KEEP_RUNS` rows, trimmed as a new one
 * starts, so the table never grows with uptime. `text` is the result or the error, cut at `MAX_TEXT`.
 */

db.exec(`CREATE TABLE IF NOT EXISTS scheduler_runs (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  kind TEXT NOT NULL, item_id TEXT NOT NULL, workspace_id TEXT NOT NULL,
  started_at INTEGER NOT NULL, finished_at INTEGER, status TEXT NOT NULL, trigger TEXT NOT NULL,
  duration_ms INTEGER, text TEXT, truncated INTEGER NOT NULL DEFAULT 0
)`);
db.exec(`CREATE INDEX IF NOT EXISTS scheduler_runs_item ON scheduler_runs (kind, item_id, id DESC)`);

export const KEEP_RUNS = 50;
export const MAX_TEXT = 4096;
export const PAGE_DEFAULT = 20;

/** The `?limit=&before=` of the runs route; both optional positive integers, the limit capped at `KEEP_RUNS`. */
export const runsQuery = z.object({
  limit: z.coerce.number().int().min(1).max(KEEP_RUNS).default(PAGE_DEFAULT),
  before: z.coerce.number().int().min(1).optional(),
});
export const schedulerKind = z.enum(['reminder', 'routine']);

interface Row {
  id: number;
  kind: SchedulerKind;
  item_id: string;
  workspace_id: string;
  started_at: number;
  finished_at: number | null;
  status: SchedulerRunStatus;
  trigger: SchedulerTrigger;
  duration_ms: number | null;
  text: string | null;
  truncated: number;
}

const toRun = (r: Row): SchedulerRun => ({
  id: r.id,
  kind: r.kind,
  itemId: r.item_id,
  workspaceId: r.workspace_id,
  startedAt: r.started_at,
  finishedAt: r.finished_at,
  status: r.status,
  trigger: r.trigger,
  durationMs: r.duration_ms,
  text: r.text,
  truncated: r.truncated === 1,
});

const clip = (text: string | null | undefined) => {
  const t = text?.trim() ?? '';
  if (!t) return { text: null, truncated: 0 };
  return t.length > MAX_TEXT ? { text: t.slice(0, MAX_TEXT), truncated: 1 } : { text: t, truncated: 0 };
};

export interface RunStart {
  kind: SchedulerKind;
  itemId: string;
  workspaceId: string;
  trigger?: SchedulerTrigger;
}

/** Record a run that just started (`fired`); returns its id. Trims the item to its newest `KEEP_RUNS`. */
export function startRun(s: RunStart, now = Date.now()): number {
  const out = db
    .prepare(`INSERT INTO scheduler_runs (kind, item_id, workspace_id, started_at, status, trigger) VALUES (?, ?, ?, ?, 'fired', ?)`)
    .run(s.kind, s.itemId, s.workspaceId, now, s.trigger ?? 'schedule');
  db.prepare(
    `DELETE FROM scheduler_runs WHERE kind = ? AND item_id = ? AND id NOT IN (SELECT id FROM scheduler_runs WHERE kind = ? AND item_id = ? ORDER BY id DESC LIMIT ?)`,
  ).run(s.kind, s.itemId, s.kind, s.itemId, KEEP_RUNS);
  return Number(out.lastInsertRowid);
}

/** Finish a run still `fired`; a run cancelled meanwhile (or finished twice) keeps its first outcome. */
export function finishRun(id: number, status: Exclude<SchedulerRunStatus, 'fired'>, text?: string | null, now = Date.now()): void {
  const c = clip(text);
  db.prepare(
    `UPDATE scheduler_runs SET status = ?, finished_at = ?, duration_ms = MAX(0, ? - started_at), text = ?, truncated = ? WHERE id = ? AND status = 'fired'`,
  ).run(status, now, now, c.text, c.truncated, id);
}

/** A run that did nothing, recorded in one step (started and finished now). */
export function recordRun(s: RunStart, status: Exclude<SchedulerRunStatus, 'fired'>, text?: string | null, now = Date.now()): void {
  finishRun(startRun(s, now), status, text, now);
}

/** The item was cancelled: its runs still in flight end as `cancelled`. */
export function cancelOpenRuns(kind: SchedulerKind, itemId: string, now = Date.now()): void {
  db.prepare(
    `UPDATE scheduler_runs SET status = 'cancelled', finished_at = ?, duration_ms = MAX(0, ? - started_at) WHERE kind = ? AND item_id = ? AND status = 'fired'`,
  ).run(now, now, kind, itemId);
}

/** At startup: runs left `fired` by a process that died mid-run can never finish; mark them failed. */
export function failInterruptedRuns(now = Date.now()): number {
  const out = db
    .prepare(
      `UPDATE scheduler_runs SET status = 'failed', finished_at = ?, duration_ms = MAX(0, ? - started_at), text = 'interrupted: the server stopped before the run finished' WHERE status = 'fired' AND started_at < ?`,
    )
    .run(now, now, now);
  return Number(out.changes);
}

/** An item's runs, newest first. `before` is the id to continue from (a page's `nextBefore`). */
export function listRuns(kind: SchedulerKind, itemId: string, opts: { limit?: number; before?: number } = {}): SchedulerRunPage {
  const limit = Math.min(KEEP_RUNS, Math.max(1, opts.limit ?? PAGE_DEFAULT));
  const rows = db
    .prepare(`SELECT * FROM scheduler_runs WHERE kind = ? AND item_id = ? AND id < ? ORDER BY id DESC LIMIT ?`)
    .all(kind, itemId, opts.before ?? Number.MAX_SAFE_INTEGER, limit + 1) as unknown as Row[];
  const more = rows.length > limit;
  const runs = rows.slice(0, limit).map(toRun);
  return { runs, nextBefore: more ? runs[runs.length - 1]!.id : null };
}

/** The newest run of an item, or null before its first. */
export function lastRun(kind: SchedulerKind, itemId: string): SchedulerRun | null {
  const row = db.prepare(`SELECT * FROM scheduler_runs WHERE kind = ? AND item_id = ? ORDER BY id DESC LIMIT 1`).get(kind, itemId) as Row | undefined;
  return row ? toRun(row) : null;
}
