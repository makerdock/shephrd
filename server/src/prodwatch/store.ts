import {
  PRODWATCH_DEFAULT_SETTINGS,
  type Anomaly,
  type AnomalyState,
  type DataSource,
  type DataSourceConnection,
  type DataSourceStatus,
  type ProdWatchBudget,
  type ProdWatchCaps,
  type ProdWatchMode,
  type ProdWatchSettings,
} from '@shephrd/shared';
import { db, parseJson } from '../store/db.ts';

/**
 * Prod watch's tables (docs/adr/0007-prod-watch.md). Nothing secret is stored: a source's `connection` is `{via, ref}`
 * (a toolkit slug or a secret id), and evidence is redacted before it gets here (every bound string also passes
 * `redactStored` in db.ts).
 *
 * - `data_sources`: one row per (Workspace, kind).
 * - `anomalies`: one row per fingerprint per source; `state` is the pipeline's step.
 * - `prodwatch_budget`: what a day has used (research Sessions, source calls, cards).
 * - `prodwatch_settings`: a single row: the switch and the caps.
 */

db.exec(`
  CREATE TABLE IF NOT EXISTS data_sources (
    id TEXT PRIMARY KEY,
    workspace_id TEXT NOT NULL,
    kind TEXT NOT NULL,
    status TEXT NOT NULL,
    evidence TEXT NOT NULL DEFAULT '[]',
    connection TEXT,
    cadence_ms INTEGER NOT NULL,
    last_scan_at INTEGER,
    cursor TEXT,
    baseline TEXT,
    error TEXT,
    created_at INTEGER NOT NULL,
    UNIQUE (workspace_id, kind)
  );
  CREATE TABLE IF NOT EXISTS anomalies (
    id TEXT PRIMARY KEY,
    workspace_id TEXT NOT NULL,
    source_id TEXT NOT NULL,
    fingerprint TEXT NOT NULL,
    kind TEXT NOT NULL,
    severity TEXT NOT NULL,
    first_seen INTEGER NOT NULL,
    last_seen INTEGER NOT NULL,
    count INTEGER NOT NULL DEFAULT 1,
    state TEXT NOT NULL,
    cooldown_until INTEGER,
    request_id TEXT,
    pr_url TEXT,
    issue_url TEXT,
    card_id TEXT,
    summary TEXT NOT NULL,
    evidence_redacted TEXT NOT NULL DEFAULT '[]',
    UNIQUE (source_id, fingerprint)
  );
  CREATE INDEX IF NOT EXISTS anomalies_workspace ON anomalies (workspace_id, state);
  CREATE TABLE IF NOT EXISTS prodwatch_budget (
    day TEXT PRIMARY KEY,
    research_sessions INTEGER NOT NULL DEFAULT 0,
    source_calls INTEGER NOT NULL DEFAULT 0,
    cards INTEGER NOT NULL DEFAULT 0
  );
  CREATE TABLE IF NOT EXISTS prodwatch_settings (
    id INTEGER PRIMARY KEY CHECK (id = 1),
    mode TEXT NOT NULL,
    caps TEXT NOT NULL
  );
`);

// ---- Data sources -----------------------------------------------------------------------

interface SourceRow {
  id: string;
  workspace_id: string;
  kind: string;
  status: string;
  evidence: string;
  connection: string | null;
  cadence_ms: number;
  last_scan_at: number | null;
  cursor: string | null;
  baseline: string | null;
  error: string | null;
  created_at: number;
}

function toSource(r: SourceRow): DataSource {
  return {
    id: r.id,
    workspaceId: r.workspace_id,
    kind: r.kind as DataSource['kind'],
    status: r.status as DataSourceStatus,
    evidence: parseJson<string[]>(r.evidence),
    connection: r.connection ? parseJson<DataSourceConnection>(r.connection) : null,
    cadenceMs: r.cadence_ms,
    lastScanAt: r.last_scan_at,
    cursor: r.cursor,
    baseline: r.baseline ? parseJson<unknown>(r.baseline) : null,
    error: r.error,
    createdAt: r.created_at,
  };
}

/** Inserts the source, or replaces the row for the same (Workspace, kind) keeping its id and creation time. */
export function upsertSource(s: DataSource): DataSource {
  const existing = getSourceByKind(s.workspaceId, s.kind);
  const id = existing?.id ?? s.id;
  const createdAt = existing?.createdAt ?? s.createdAt;
  db.prepare(
    `INSERT OR REPLACE INTO data_sources (id, workspace_id, kind, status, evidence, connection, cadence_ms, last_scan_at, cursor, baseline, error, created_at)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
  ).run(
    id,
    s.workspaceId,
    s.kind,
    s.status,
    JSON.stringify(s.evidence),
    s.connection ? JSON.stringify(s.connection) : null,
    s.cadenceMs,
    s.lastScanAt,
    s.cursor,
    s.baseline === null || s.baseline === undefined ? null : JSON.stringify(s.baseline),
    s.error,
    createdAt,
  );
  return { ...s, id, createdAt };
}

export function getSource(id: string): DataSource | null {
  const r = db.prepare(`SELECT * FROM data_sources WHERE id = ?`).get(id) as SourceRow | undefined;
  return r ? toSource(r) : null;
}

export function getSourceByKind(workspaceId: string, kind: DataSource['kind']): DataSource | null {
  const r = db.prepare(`SELECT * FROM data_sources WHERE workspace_id = ? AND kind = ?`).get(workspaceId, kind) as SourceRow | undefined;
  return r ? toSource(r) : null;
}

/** Every source, or one Workspace's, oldest first. */
export function listSources(workspaceId?: string): DataSource[] {
  const rows = (
    workspaceId === undefined
      ? db.prepare(`SELECT * FROM data_sources ORDER BY created_at, id`).all()
      : db.prepare(`SELECT * FROM data_sources WHERE workspace_id = ? ORDER BY created_at, id`).all(workspaceId)
  ) as unknown as SourceRow[];
  return rows.map(toSource);
}

export function setSourceStatus(id: string, status: DataSourceStatus, error: string | null = null) {
  db.prepare(`UPDATE data_sources SET status = ?, error = ? WHERE id = ?`).run(status, error, id);
}

/** After a scan: the new cursor and baseline, and when it ran. */
export function recordScan(id: string, at: number, cursor: string | null, baseline: unknown | null) {
  db.prepare(`UPDATE data_sources SET last_scan_at = ?, cursor = ?, baseline = ?, error = NULL WHERE id = ?`).run(
    at,
    cursor,
    baseline === null ? null : JSON.stringify(baseline),
    id,
  );
}

export function deleteSource(id: string) {
  db.prepare(`DELETE FROM data_sources WHERE id = ?`).run(id);
}

// ---- Anomalies --------------------------------------------------------------------------

interface AnomalyRow {
  id: string;
  workspace_id: string;
  source_id: string;
  fingerprint: string;
  kind: string;
  severity: string;
  first_seen: number;
  last_seen: number;
  count: number;
  state: string;
  cooldown_until: number | null;
  request_id: string | null;
  pr_url: string | null;
  issue_url: string | null;
  card_id: string | null;
  summary: string;
  evidence_redacted: string;
}

function toAnomaly(r: AnomalyRow): Anomaly {
  return {
    id: r.id,
    workspaceId: r.workspace_id,
    sourceId: r.source_id,
    fingerprint: r.fingerprint,
    kind: r.kind as Anomaly['kind'],
    severity: r.severity as Anomaly['severity'],
    firstSeen: r.first_seen,
    lastSeen: r.last_seen,
    count: r.count,
    state: r.state as AnomalyState,
    cooldownUntil: r.cooldown_until,
    requestId: r.request_id,
    prUrl: r.pr_url,
    issueUrl: r.issue_url,
    cardId: r.card_id,
    summary: r.summary,
    evidenceRedacted: parseJson<string[]>(r.evidence_redacted),
  };
}

/** Inserts or replaces the anomaly by id (one row per source + fingerprint). */
export function saveAnomaly(a: Anomaly) {
  db.prepare(
    `INSERT OR REPLACE INTO anomalies (id, workspace_id, source_id, fingerprint, kind, severity, first_seen, last_seen, count, state,
       cooldown_until, request_id, pr_url, issue_url, card_id, summary, evidence_redacted)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
  ).run(
    a.id,
    a.workspaceId,
    a.sourceId,
    a.fingerprint,
    a.kind,
    a.severity,
    a.firstSeen,
    a.lastSeen,
    a.count,
    a.state,
    a.cooldownUntil,
    a.requestId,
    a.prUrl,
    a.issueUrl,
    a.cardId,
    a.summary,
    JSON.stringify(a.evidenceRedacted),
  );
}

export function getAnomaly(id: string): Anomaly | null {
  const r = db.prepare(`SELECT * FROM anomalies WHERE id = ?`).get(id) as AnomalyRow | undefined;
  return r ? toAnomaly(r) : null;
}

export function getAnomalyByFingerprint(sourceId: string, fingerprint: string): Anomaly | null {
  const r = db.prepare(`SELECT * FROM anomalies WHERE source_id = ? AND fingerprint = ?`).get(sourceId, fingerprint) as AnomalyRow | undefined;
  return r ? toAnomaly(r) : null;
}

const CLOSED: AnomalyState[] = ['dismissed', 'muted', 'resolved'];

/** Newest first. `openOnly` leaves out dismissed, muted and resolved ones. */
export function listAnomalies(opts: { workspaceId?: string; openOnly?: boolean } = {}): Anomaly[] {
  const where: string[] = [];
  const args: string[] = [];
  if (opts.workspaceId !== undefined) {
    where.push(`workspace_id = ?`);
    args.push(opts.workspaceId);
  }
  if (opts.openOnly) where.push(`state NOT IN (${CLOSED.map(() => '?').join(', ')})`);
  const sql = `SELECT * FROM anomalies${where.length ? ` WHERE ${where.join(' AND ')}` : ''} ORDER BY last_seen DESC, id`;
  const rows = db.prepare(sql).all(...args, ...(opts.openOnly ? CLOSED : [])) as unknown as AnomalyRow[];
  return rows.map(toAnomaly);
}

export function setAnomalyState(id: string, state: AnomalyState) {
  db.prepare(`UPDATE anomalies SET state = ? WHERE id = ?`).run(state, id);
}

// ---- Budget -----------------------------------------------------------------------------

export type BudgetField = 'researchSessions' | 'sourceCalls' | 'cards';
const BUDGET_COLUMN: Record<BudgetField, string> = { researchSessions: 'research_sessions', sourceCalls: 'source_calls', cards: 'cards' };

/** `YYYY-MM-DD` in the server's local time. */
export function dayKey(at: number = Date.now()): string {
  const d = new Date(at);
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;
}

export function readBudget(at: number = Date.now()): ProdWatchBudget {
  const day = dayKey(at);
  const r = db.prepare(`SELECT research_sessions, source_calls, cards FROM prodwatch_budget WHERE day = ?`).get(day) as
    | { research_sessions: number; source_calls: number; cards: number }
    | undefined;
  return { day, researchSessions: r?.research_sessions ?? 0, sourceCalls: r?.source_calls ?? 0, cards: r?.cards ?? 0 };
}

/** Adds `by` (default 1) to today's counter and returns today's budget. */
export function bumpBudget(field: BudgetField, by = 1, at: number = Date.now()): ProdWatchBudget {
  const day = dayKey(at);
  const col = BUDGET_COLUMN[field];
  db.prepare(`INSERT OR IGNORE INTO prodwatch_budget (day) VALUES (?)`).run(day);
  db.prepare(`UPDATE prodwatch_budget SET ${col} = ${col} + ? WHERE day = ?`).run(by, day);
  return readBudget(at);
}

// ---- Settings ---------------------------------------------------------------------------

const MODES: ProdWatchMode[] = ['off', 'detect-only', 'on'];
const CAP_KEYS: (keyof ProdWatchCaps)[] = ['researchPerDay', 'cardsPerWorkspacePerDay', 'sourceCallsPerDay'];

/** The saved settings; the default (detect-only) until someone sets them. Bad saved values fall back to the default. */
export function getSettings(): ProdWatchSettings {
  const r = db.prepare(`SELECT mode, caps FROM prodwatch_settings WHERE id = 1`).get() as { mode: string; caps: string } | undefined;
  const d = PRODWATCH_DEFAULT_SETTINGS;
  const caps = { ...d.caps };
  if (r) {
    let saved: Partial<ProdWatchCaps> = {};
    try {
      saved = parseJson<Partial<ProdWatchCaps>>(r.caps);
    } catch {
      /* keep the defaults */
    }
    for (const k of CAP_KEYS) {
      const v = saved[k];
      if (typeof v === 'number' && Number.isInteger(v) && v >= 0) caps[k] = v;
    }
  }
  return { mode: r && MODES.includes(r.mode as ProdWatchMode) ? (r.mode as ProdWatchMode) : d.mode, caps };
}

export interface ProdWatchSettingsPatch {
  mode?: ProdWatchMode;
  caps?: Partial<ProdWatchCaps>;
}

/** A PUT body: a PATCH of `mode` and/or any of `caps` (whole non-negative integers). Null when it is not one. */
export function parseSettingsPatch(raw: unknown): ProdWatchSettingsPatch | null {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null;
  const { mode, caps } = raw as { mode?: unknown; caps?: unknown };
  const out: ProdWatchSettingsPatch = {};
  if (mode !== undefined) {
    if (!MODES.includes(mode as ProdWatchMode)) return null;
    out.mode = mode as ProdWatchMode;
  }
  if (caps !== undefined) {
    if (!caps || typeof caps !== 'object' || Array.isArray(caps)) return null;
    const c: Partial<ProdWatchCaps> = {};
    for (const [k, v] of Object.entries(caps)) {
      if (!CAP_KEYS.includes(k as keyof ProdWatchCaps) || typeof v !== 'number' || !Number.isInteger(v) || v < 0) return null;
      c[k as keyof ProdWatchCaps] = v;
    }
    out.caps = c;
  }
  return out;
}

/** Applies a patch and returns the settings now in force. */
export function setSettings(patch: ProdWatchSettingsPatch): ProdWatchSettings {
  const cur = getSettings();
  const next: ProdWatchSettings = { mode: patch.mode ?? cur.mode, caps: { ...cur.caps, ...patch.caps } };
  db.prepare(`INSERT OR REPLACE INTO prodwatch_settings (id, mode, caps) VALUES (1, ?, ?)`).run(next.mode, JSON.stringify(next.caps));
  return next;
}
