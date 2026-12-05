import { db, parseJson } from '../store/db.ts';
import type { Triage } from './triage.ts';

/**
 * What the anomaly pipeline keeps beside the `anomalies` row (pipeline.ts):
 * - `prodwatch_research`: one row per anomaly whose research was started (when, so a stuck one stops counting against the
 *   concurrency caps), plus what its delivery parsed to (`json`, a `Triage`) or why it couldn't (`error`).
 * - `prodwatch_fix`: one row per anomaly whose fix Session was started (`trigger` auto or user), the once-per-anomaly guard,
 *   and why it failed or couldn't (`error`). Fix Sessions are not counted in `prodwatch_budget` (that would need a shared-type
 *   change); the guard is this row.
 * - `prodwatch_digest`: the one digest card of a Workspace's day, so a restart updates it instead of adding another.
 * Strings are redacted by db.ts on the way in, like everything else.
 */

db.exec(`
  CREATE TABLE IF NOT EXISTS prodwatch_research (
    anomaly_id TEXT PRIMARY KEY,
    started_at INTEGER NOT NULL,
    json TEXT,
    error TEXT
  );
  CREATE TABLE IF NOT EXISTS prodwatch_fix (
    anomaly_id TEXT PRIMARY KEY,
    started_at INTEGER NOT NULL,
    trigger TEXT NOT NULL,
    error TEXT
  );
  CREATE TABLE IF NOT EXISTS prodwatch_digest (
    workspace_id TEXT NOT NULL,
    day TEXT NOT NULL,
    card_id TEXT NOT NULL,
    PRIMARY KEY (workspace_id, day)
  );
`);

export interface Research {
  anomalyId: string;
  startedAt: number;
  triage: Triage | null;
  error: string | null;
}

interface Row {
  anomaly_id: string;
  started_at: number;
  json: string | null;
  error: string | null;
}

const toResearch = (r: Row): Research => ({ anomalyId: r.anomaly_id, startedAt: r.started_at, triage: r.json ? parseJson<Triage>(r.json) : null, error: r.error });

export function getResearch(anomalyId: string): Research | null {
  const r = db.prepare(`SELECT * FROM prodwatch_research WHERE anomaly_id = ?`).get(anomalyId) as Row | undefined;
  return r ? toResearch(r) : null;
}

export function startResearch(anomalyId: string, at: number) {
  db.prepare(`INSERT OR REPLACE INTO prodwatch_research (anomaly_id, started_at, json, error) VALUES (?, ?, NULL, NULL)`).run(anomalyId, at);
}

export function clearResearch(anomalyId: string) {
  db.prepare(`DELETE FROM prodwatch_research WHERE anomaly_id = ?`).run(anomalyId);
}

export function saveTriage(anomalyId: string, triage: Triage) {
  db.prepare(`UPDATE prodwatch_research SET json = ?, error = NULL WHERE anomaly_id = ?`).run(JSON.stringify(triage), anomalyId);
}

export function saveUnreadable(anomalyId: string, reason: string) {
  db.prepare(`UPDATE prodwatch_research SET error = ? WHERE anomaly_id = ?`).run(reason.slice(0, 300), anomalyId);
}

/** Anomaly ids whose research started at or after `since` (the ones that count as running while still `researching`). */
export function researchStartedSince(since: number): Set<string> {
  const rows = db.prepare(`SELECT anomaly_id FROM prodwatch_research WHERE started_at >= ?`).all(since) as { anomaly_id: string }[];
  return new Set(rows.map((r) => r.anomaly_id));
}

export const getDigestCard = (workspaceId: string, day: string): string | null =>
  (db.prepare(`SELECT card_id FROM prodwatch_digest WHERE workspace_id = ? AND day = ?`).get(workspaceId, day) as { card_id: string } | undefined)?.card_id ?? null;

export function setDigestCard(workspaceId: string, day: string, cardId: string) {
  db.prepare(`INSERT OR REPLACE INTO prodwatch_digest (workspace_id, day, card_id) VALUES (?, ?, ?)`).run(workspaceId, day, cardId);
}

export interface Fix {
  anomalyId: string;
  startedAt: number;
  trigger: 'auto' | 'user';
  error: string | null;
}

export function getFix(anomalyId: string): Fix | null {
  const r = db.prepare(`SELECT * FROM prodwatch_fix WHERE anomaly_id = ?`).get(anomalyId) as { anomaly_id: string; started_at: number; trigger: 'auto' | 'user'; error: string | null } | undefined;
  return r ? { anomalyId: r.anomaly_id, startedAt: r.started_at, trigger: r.trigger, error: r.error } : null;
}

export function startFix(anomalyId: string, at: number, trigger: 'auto' | 'user') {
  db.prepare(`INSERT OR REPLACE INTO prodwatch_fix (anomaly_id, started_at, trigger, error) VALUES (?, ?, ?, NULL)`).run(anomalyId, at, trigger);
}

export function failFix(anomalyId: string, error: string) {
  db.prepare(`UPDATE prodwatch_fix SET error = ? WHERE anomaly_id = ?`).run(error.slice(0, 300), anomalyId);
}

export function clearFix(anomalyId: string) {
  db.prepare(`DELETE FROM prodwatch_fix WHERE anomaly_id = ?`).run(anomalyId);
}
