import { randomUUID } from 'node:crypto';
import type { DataSource } from '@shephrd/shared';
import { db, parseJson } from '../store/db.ts';
import { redactPersonal } from '../redact.ts';
import type { Signal } from './adapters/types.ts';
import { HOUR_MS, baselineRate, isSpike, readBaseline, SPIKE_FACTOR } from './baseline.ts';
import { getSettings, listSources } from './store.ts';

/**
 * Deploy and merge events and their post-deploy windows (docs/plans/prod-watch.md §3). A deploy (a finished production
 * Vercel deployment) or a merge into a Workspace's default branch is recorded once, with a snapshot of each connected
 * source's baseline as it stood at that moment. At +5, +15 and +60 minutes the scanner runs an extra scan of that
 * Workspace's sources and compares what it finds with the snapshot, never with the live baseline, which the scans
 * themselves keep feeding.
 *
 * Nothing here scans or spawns: it is the table, the pure comparisons, and the lookups the scanner calls.
 */

const MIN = 60_000;
export const WINDOWS_MIN = [5, 15, 60] as const;
/** A window not run within this long after its time is given up (a server that was down, a source in backoff). */
export const WINDOW_GRACE_MS = 15 * MIN;
/** A deploy older than this when it is first seen has no window left worth running: it is not recorded. */
export const DEPLOY_HORIZON_MS = WINDOWS_MIN[WINDOWS_MIN.length - 1]! * MIN + WINDOW_GRACE_MS;
const KEEP_MS = 7 * 24 * HOUR_MS;
const MAX_SEEN = 200;

export type DeployKind = 'vercel-deploy' | 'merge';

/** What a source looked like when the deploy happened. Counts and fingerprint hashes only. */
export interface PreSnapshot {
  rate: number;
  seen: string[];
}

export interface DeployRow {
  id: string;
  workspaceId: string;
  sourceId: string | null;
  kind: DeployKind;
  ref: string;
  sha: string | null;
  at: number;
  /** Per source id. */
  pre: Record<string, PreSnapshot>;
  /** Errors each source reported since the deploy, summed over its scans. */
  errors: Record<string, number>;
  windowsDone: number[];
  createdAt: number;
}

db.exec(`
  CREATE TABLE IF NOT EXISTS prodwatch_deploys (
    id TEXT PRIMARY KEY,
    workspace_id TEXT NOT NULL,
    source_id TEXT,
    kind TEXT NOT NULL,
    ref TEXT NOT NULL,
    sha TEXT,
    at INTEGER NOT NULL,
    pre TEXT NOT NULL DEFAULT '{}',
    errors TEXT NOT NULL DEFAULT '{}',
    windows_done TEXT NOT NULL DEFAULT '[]',
    created_at INTEGER NOT NULL,
    UNIQUE (workspace_id, kind, ref)
  );
  CREATE INDEX IF NOT EXISTS prodwatch_deploys_at ON prodwatch_deploys (workspace_id, at);
`);

interface Row {
  id: string;
  workspace_id: string;
  source_id: string | null;
  kind: string;
  ref: string;
  sha: string | null;
  at: number;
  pre: string;
  errors: string;
  windows_done: string;
  created_at: number;
}

const toRow = (r: Row): DeployRow => ({
  id: r.id,
  workspaceId: r.workspace_id,
  sourceId: r.source_id,
  kind: r.kind as DeployKind,
  ref: r.ref,
  sha: r.sha,
  at: r.at,
  pre: parseJson<Record<string, PreSnapshot>>(r.pre),
  errors: parseJson<Record<string, number>>(r.errors),
  windowsDone: parseJson<number[]>(r.windows_done),
  createdAt: r.created_at,
});

export function getDeploy(id: string): DeployRow | null {
  const r = db.prepare(`SELECT * FROM prodwatch_deploys WHERE id = ?`).get(id) as Row | undefined;
  return r ? toRow(r) : null;
}

export function listDeploys(workspaceId?: string): DeployRow[] {
  const rows = (workspaceId
    ? db.prepare(`SELECT * FROM prodwatch_deploys WHERE workspace_id = ? ORDER BY at, id`).all(workspaceId)
    : db.prepare(`SELECT * FROM prodwatch_deploys ORDER BY at, id`).all()) as unknown as Row[];
  return rows.map(toRow);
}

/** What shows in evidence: the short sha when there is one, else the id. */
export const deployLabel = (d: Pick<DeployRow, 'ref' | 'sha'>): string => (d.sha ? d.sha.slice(0, 7) : d.ref).slice(0, 40);

const clean = (s: string, max: number) => redactPersonal(s).replace(/\s+/g, ' ').trim().slice(0, max);

export interface DeployInput {
  workspaceId: string;
  sourceId: string | null;
  kind: DeployKind;
  /** What makes the event the same event: a deployment id, or a merge commit (else the PR url). */
  ref: string;
  sha: string | null;
  at: number;
}

/** The baseline of every source in the Workspace that has been scanned at least once, as it stands now. */
function snapshot(workspaceId: string, at: number): Record<string, PreSnapshot> {
  const pre: Record<string, PreSnapshot> = {};
  for (const s of listSources(workspaceId)) {
    if (s.status !== 'connected' || s.lastScanAt === null) continue;
    const b = readBaseline(s.baseline, at);
    pre[s.id] = { rate: baselineRate(b, at), seen: b.seen.slice(-MAX_SEEN) };
  }
  return pre;
}

/**
 * Records one event, once: a repeat of the same (Workspace, kind, ref) is ignored, so a restart or a rescan never
 * records it twice. Returns the new row, or null when nothing was recorded (mode off, a duplicate, or an event too old to
 * have a window left). Call it BEFORE the scan's data goes into the baseline, so the snapshot is the pre-deploy one.
 */
export function recordDeploy(input: DeployInput, now: number): DeployRow | null {
  if (getSettings().mode === 'off') return null;
  if (now - input.at > DEPLOY_HORIZON_MS) return null;
  const ref = clean(input.ref, 200);
  if (!ref) return null;
  const row: DeployRow = {
    id: `dp-${randomUUID().slice(0, 8)}`,
    workspaceId: input.workspaceId,
    sourceId: input.sourceId,
    kind: input.kind,
    ref,
    sha: input.sha ? clean(input.sha, 64) : null,
    at: input.at,
    pre: snapshot(input.workspaceId, input.at),
    errors: {},
    windowsDone: [],
    createdAt: now,
  };
  const r = db
    .prepare(
      `INSERT OR IGNORE INTO prodwatch_deploys (id, workspace_id, source_id, kind, ref, sha, at, pre, errors, windows_done, created_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, '{}', '[]', ?)`,
    )
    .run(row.id, row.workspaceId, row.sourceId, row.kind, row.ref, row.sha, row.at, JSON.stringify(row.pre), row.createdAt);
  db.prepare(`DELETE FROM prodwatch_deploys WHERE at < ?`).run(now - KEEP_MS);
  return r.changes > 0 ? row : null;
}

/** The finished-deployment signals a Vercel scan result carries (`VercelScanResult.deploys`); anything else yields none. */
export function deploysOf(result: unknown): { id: string; at: number; sha: string | null; state: string; target: string | null }[] {
  const list = (result as { deploys?: unknown } | null)?.deploys;
  if (!Array.isArray(list)) return [];
  const out = [];
  for (const d of list as Record<string, unknown>[]) {
    if (d && typeof d.id === 'string' && typeof d.at === 'number' && Number.isFinite(d.at) && typeof d.state === 'string') {
      out.push({ id: d.id, at: d.at, sha: typeof d.sha === 'string' ? d.sha : null, state: d.state, target: typeof d.target === 'string' ? d.target : null });
    }
  }
  return out;
}

/** Records each successful production deployment in a Vercel scan result. Returns how many were new. */
export function recordVercelDeploys(source: DataSource, result: unknown, now: number): number {
  let n = 0;
  for (const d of deploysOf(result)) {
    if (d.state !== 'READY' || d.target !== 'production') continue;
    if (recordDeploy({ workspaceId: source.workspaceId, sourceId: source.id, kind: 'vercel-deploy', ref: d.id, sha: d.sha, at: d.at }, now)) n++;
  }
  return n;
}

/** Windows that are due and not done, oldest first. A deploy past every window's grace has none. */
export function dueWindows(now: number): { deploy: DeployRow; min: number; late: boolean }[] {
  const out: { deploy: DeployRow; min: number; late: boolean }[] = [];
  const rows = db.prepare(`SELECT * FROM prodwatch_deploys WHERE at > ? ORDER BY at, id`).all(now - DEPLOY_HORIZON_MS - 5 * MIN) as unknown as Row[];
  for (const r of rows) {
    const deploy = toRow(r);
    for (const min of WINDOWS_MIN) {
      const dueAt = deploy.at + min * MIN;
      if (deploy.windowsDone.includes(min) || now < dueAt) continue;
      out.push({ deploy, min, late: now > dueAt + WINDOW_GRACE_MS });
    }
  }
  return out;
}

export function markWindowDone(id: string, min: number) {
  const d = getDeploy(id);
  if (!d || d.windowsDone.includes(min)) return;
  db.prepare(`UPDATE prodwatch_deploys SET windows_done = ? WHERE id = ?`).run(JSON.stringify([...d.windowsDone, min].sort((a, b) => a - b)), id);
}

export function addDeployErrors(id: string, sourceId: string, n: number) {
  if (n <= 0) return;
  const d = getDeploy(id);
  if (!d) return;
  d.errors[sourceId] = (d.errors[sourceId] ?? 0) + n;
  db.prepare(`UPDATE prodwatch_deploys SET errors = ? WHERE id = ?`).run(JSON.stringify(d.errors), id);
}

/** What one scan of one source knows about the deploy it falls after. */
export interface DeployContext {
  id: string;
  label: string;
  at: number;
  pre: PreSnapshot | null;
  /** Errors this source reported since the deploy, before this scan. */
  errorsBefore: number;
  /** The window this scan is for (5, 15, 60), or null for an ordinary tick inside the deploy's hour. */
  windowMin: number | null;
}

/**
 * The latest deploy of the source's Workspace that this scan falls after (within its last window and grace), for the
 * source. Null when there is none, or the source had no baseline when the deploy happened (nothing to compare with).
 */
export function deployContext(source: DataSource, now: number, windowMin: number | null, only?: string): DeployContext | null {
  const rows = db
    .prepare(`SELECT * FROM prodwatch_deploys WHERE workspace_id = ? AND at <= ? AND at > ? ORDER BY at DESC, id DESC`)
    .all(source.workspaceId, now, now - DEPLOY_HORIZON_MS) as unknown as Row[];
  const row = rows.map(toRow).find((d) => (only ? d.id === only : true));
  if (!row) return null;
  return { id: row.id, label: deployLabel(row), at: row.at, pre: row.pre[source.id] ?? null, errorsBefore: row.errors[source.id] ?? 0, windowMin };
}

const after = (ctx: DeployContext, now: number) => `after deploy ${ctx.label}, +${ctx.windowMin ?? Math.max(1, Math.round((now - ctx.at) / MIN))} min`;

/** The lines a brand-new error group carries when it first appears after a deploy. Empty when the group was already in the pre-deploy baseline. */
export function newGroupLines(ctx: DeployContext, fp: string, now: number): string[] {
  if (!ctx.pre || ctx.pre.seen.includes(fp)) return [];
  return [`regressionOf: ${ctx.label}`, `first seen ${after(ctx, now)}`];
}

/**
 * A window's error-rate spike: the errors since the deploy, scaled to an hour, against the PRE-deploy hourly rate (the
 * snapshot, not the live baseline), with the same absolute floor and minimum sample as every other spike.
 */
export function deploySpike(ctx: DeployContext, errorCount: number, now: number): Signal | null {
  if (ctx.windowMin === null || !ctx.pre) return null;
  const errors = ctx.errorsBefore + errorCount;
  const elapsed = Math.max(now - ctx.at, WINDOWS_MIN[0] * MIN);
  const perHour = Math.round((errors * HOUR_MS) / elapsed);
  if (!isSpike({ hourCount: perHour, baseline: ctx.pre.rate, scanSample: errors })) return null;
  return {
    kind: 'error-spike',
    signature: 'error-rate',
    severity: 'high',
    count: errors,
    evidence: [
      `${errors} errors ${after(ctx, now)}: about ${perHour} an hour against ${ctx.pre.rate.toFixed(1)} an hour before the deploy (spike at ${SPIKE_FACTOR}× or more)`,
      `regressionOf: ${ctx.label}`,
    ],
  };
}
