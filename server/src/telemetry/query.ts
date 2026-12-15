import type { SQLInputValue } from 'node:sqlite';
import type { TelemetryStore } from './store.ts';

/**
 * Read side of the telemetry store: the same six questions atel answers, as plain objects the CLI prints and the MCP tools
 * return. Reads never change the store. Lists are bounded and paginate by a cursor (`after` / `before`); full args and
 * results come only from `action()`.
 */

export class TelemetryQueryError extends Error {
  status: number;
  constructor(status: number, message: string) {
    super(message);
    this.status = status;
  }
}

const MAX_LIMIT = 500;
/** Times go out as ISO strings: an agent can read them, and sort them as text. */
const iso = (n: number | null | undefined): string | null => (n == null ? null : new Date(n).toISOString());
/** `--since` / `since`: an ISO time, or a span back from now (`90m`, `2h`, `7d`); epoch ms. */
export function parseSince(v: string | number | undefined, now = Date.now()): number | undefined {
  if (v === undefined || v === '') return undefined;
  if (typeof v === 'number') return v;
  const m = /^(\d+)\s*([mhd])$/.exec(v.trim());
  if (m) return now - Number(m[1]) * { m: 60_000, h: 3_600_000, d: 86_400_000 }[m[2] as 'm' | 'h' | 'd'];
  const t = Date.parse(v);
  if (!Number.isFinite(t)) throw new TelemetryQueryError(400, `since: "${v}" is neither an ISO time nor a span like 2h or 7d`);
  return t;
}
const limitOf = (n: unknown, dflt: number) => Math.min(Math.max(Math.floor(Number(n) || dflt), 1), MAX_LIMIT);
/** A literal, case-insensitive substring pattern for LIKE ... ESCAPE '\'. */
const like = (s: string) => `%${s.replace(/[\\%_]/g, (c) => `\\${c}`)}%`;

export interface SessionRow {
  id: string;
  project: string;
  harness: string;
  name: string;
  branch: string;
  cwd: string;
  startedAt: string;
  endedAt: string | null;
  lastEventAt: string;
  actions: number;
  errors: number;
  prompts: number;
}

export interface ActionRow {
  id: string;
  sessionId: string;
  project: string;
  harness: string;
  tool: string;
  summary: string;
  status: string;
  isError: boolean;
  startedAt: string | null;
  durationMs: number | null;
  seq: number;
}

export interface ActionFilter extends Scope {
  session?: string;
  tool?: string;
  search?: string;
  /** Only actions that failed (a failing tool, not a command's exit code). */
  errors?: boolean;
  /** Epoch ms, from `parseSince`. */
  since?: number;
  after?: number;
  limit?: number;
}

/**
 * What a caller may read: every field given must match. Nothing = everything (the local CLI); `project` is a display name
 * (the CLI's `--project`). An agent is held to ids, as in hierarchy/scope.ts (`telemetryScope`, api.ts).
 */
export interface Scope {
  project?: string;
  /** Workspace id. */
  workspace?: string;
  /** Orchestrator id: one Project or Session, with its Workers. */
  orchestrator?: string;
  /** One agent's pane. */
  pane?: string;
}

/** `scope` as a condition on the sessions table's columns (`alias.` first, when given), and its values. */
function scopeSql(scope: Scope, alias = ''): { where: string[]; args: string[] } {
  const where: string[] = [];
  const args: string[] = [];
  for (const [column, value] of [['project', scope.project], ['workspace', scope.workspace], ['orchestrator', scope.orchestrator], ['pane_id', scope.pane]] as const) {
    // `undefined` only: an empty id must match nothing it shouldn't, never drop the limit.
    if (value !== undefined) (where.push(`${alias}${column} = ?`), args.push(value));
  }
  return { where, args };
}

/** The same for rows that only carry a `session_id`. */
function inScope(scope: Scope): { where: string[]; args: string[] } {
  const s = scopeSql(scope);
  return s.where.length ? { where: [`session_id IN (SELECT id FROM sessions WHERE ${s.where.join(' AND ')})`], args: s.args } : s;
}

/** Resolve a full session id, or a unique prefix of one. */
export function resolveSession(store: TelemetryStore, ref: string, scope: Scope = {}): string {
  const s = scopeSql(scope);
  // The exact id first: LIMIT must not cut it behind longer ids it is a prefix of.
  const rows = store.db
    .prepare(`SELECT id FROM sessions WHERE ${[`(id = ? OR id LIKE ? ESCAPE '\\')`, ...s.where].join(' AND ')} ORDER BY length(id) LIMIT 3`)
    .all(ref, `${ref.replace(/[\\%_]/g, (c) => `\\${c}`)}%`, ...s.args) as { id: string }[];
  const exact = rows.find((r) => r.id === ref);
  if (exact) return exact.id;
  if (rows.length === 0) throw new TelemetryQueryError(404, `No session "${ref}"${scope.project ? ` in ${scope.project}` : ''}.`);
  if (rows.length > 1) throw new TelemetryQueryError(400, `"${ref}" matches several sessions; give more of its id.`);
  return rows[0]!.id;
}

export function sessions(store: TelemetryStore, o: Scope & { limit?: number; before?: string | number; id?: string } = {}): SessionRow[] {
  const s = scopeSql(o, 's.');
  const where: string[] = [...s.where];
  const args: SQLInputValue[] = [...s.args];
  if (o.before) (where.push('s.started_at < ?'), args.push(typeof o.before === 'number' ? o.before : (parseSince(o.before) ?? 0)));
  if (o.id) (where.push('s.id = ?'), args.push(o.id));
  const rows = store.db
    .prepare(
      `SELECT s.*,
         (SELECT COUNT(*) FROM actions a WHERE a.session_id = s.id) AS actions,
         (SELECT COUNT(*) FROM actions a WHERE a.session_id = s.id AND a.is_error = 1) AS errors,
         (SELECT COUNT(*) FROM events e WHERE e.session_id = s.id AND e.type = 'user_prompt') AS prompts
       FROM sessions s ${where.length ? `WHERE ${where.join(' AND ')}` : ''}
       ORDER BY s.started_at DESC, s.id DESC LIMIT ?`,
    )
    .all(...args, limitOf(o.limit, 20)) as Record<string, number | string | null>[];
  return rows.map((r) => ({
    id: r.id as string,
    project: r.project as string,
    harness: r.harness as string,
    name: r.name as string,
    branch: r.branch as string,
    cwd: r.cwd as string,
    startedAt: iso(r.started_at as number)!,
    endedAt: iso(r.ended_at as number | null),
    lastEventAt: iso(r.last_event_at as number)!,
    actions: r.actions as number,
    errors: r.errors as number,
    prompts: r.prompts as number,
  }));
}

export interface TimelineEntry {
  seq: number;
  at: string;
  type: string;
  tool?: string;
  actionId?: string;
  text: string;
}

/** One session end to end, in event order. Tool starts and finishes appear as separate entries linked by `actionId`. */
export function timeline(store: TelemetryStore, sessionRef: string, o: Scope & { after?: number; limit?: number } = {}): { session: string; entries: TimelineEntry[]; next: number | null } {
  const session = resolveSession(store, sessionRef, o);
  const limit = limitOf(o.limit, 100);
  const rows = store.db
    .prepare(`SELECT seq, ts, type, tool, tool_use_id, text FROM events WHERE session_id = ? AND seq > ? ORDER BY seq LIMIT ?`)
    .all(session, o.after ?? 0, limit + 1) as { seq: number; ts: number; type: string; tool: string; tool_use_id: string; text: string }[];
  const page = rows.slice(0, limit);
  return {
    session,
    entries: page.map((e) => ({
      seq: e.seq,
      at: iso(e.ts)!,
      type: e.type,
      ...(e.tool ? { tool: e.tool } : {}),
      ...(e.tool_use_id ? { actionId: `${session}:${e.tool_use_id}` } : {}),
      text: e.text,
    })),
    next: rows.length > limit ? page[page.length - 1]!.seq : null,
  };
}

const actionRow = (r: Record<string, unknown>): ActionRow => ({
  id: r.id as string,
  sessionId: r.session_id as string,
  project: r.project as string,
  harness: r.harness as string,
  tool: r.tool as string,
  summary: r.summary as string,
  status: r.status as string,
  isError: r.is_error === 1,
  startedAt: iso(r.started_at as number | null),
  durationMs: (r.duration_ms as number | null) ?? null,
  seq: r.start_seq as number,
});

/** Actions across sessions, newest first. `search` is a literal, case-insensitive substring of the args or the summary. */
export function actions(store: TelemetryStore, f: ActionFilter = {}): { actions: ActionRow[]; next: number | null } {
  const s = inScope(f);
  const where: string[] = [...s.where];
  const args: SQLInputValue[] = [...s.args];
  if (f.session) (where.push('session_id = ?'), args.push(resolveSession(store, f.session, f)));
  if (f.tool) (where.push('tool = ? COLLATE NOCASE'), args.push(f.tool));
  if (f.errors) where.push('is_error = 1');
  if (f.since) (where.push('started_at >= ?'), args.push(f.since));
  if (f.after) (where.push('start_seq < ?'), args.push(f.after));
  if (f.search) (where.push(`(input LIKE ? ESCAPE '\\' OR summary LIKE ? ESCAPE '\\')`), args.push(like(f.search), like(f.search)));
  const limit = limitOf(f.limit, 30);
  const rows = store.db
    .prepare(`SELECT * FROM actions ${where.length ? `WHERE ${where.join(' AND ')}` : ''} ORDER BY start_seq DESC LIMIT ?`)
    .all(...args, limit + 1) as Record<string, unknown>[];
  const page = rows.slice(0, limit).map(actionRow);
  return { actions: page, next: rows.length > limit ? page[page.length - 1]!.seq : null };
}

export interface ActionDetail extends ActionRow {
  input?: string;
  output?: string;
  outputTruncated?: boolean;
  finishedAt: string | null;
}

/** One action. Args and result are only included when asked for; the result is cut to `outputLimit` characters. */
export function action(store: TelemetryStore, id: string, o: Scope & { input?: boolean; output?: boolean; outputLimit?: number } = {}): ActionDetail {
  const s = inScope(o);
  const r = store.db.prepare(`SELECT * FROM actions WHERE ${['id = ?', ...s.where].join(' AND ')}`).get(id, ...s.args) as
    | Record<string, unknown>
    | undefined;
  if (!r) throw new TelemetryQueryError(404, `No action "${id}".`);
  const out: ActionDetail = { ...actionRow(r), finishedAt: iso(r.finished_at as number | null) };
  if (o.input) out.input = r.input as string;
  if (o.output) {
    const full = (r.result as string | null) ?? '';
    const max = Math.min(Math.max(Math.floor(o.outputLimit ?? 8192), 1), 1_048_576);
    out.output = full.length > max ? full.slice(0, max) : full;
    out.outputTruncated = full.length > max;
  }
  return out;
}

export interface SessionSummary {
  session: SessionRow;
  firstPrompt: string;
  actions: number;
  errors: number;
  orphaned: number;
  totalActionMs: number;
  byTool: { tool: string; count: number; errors: number; totalMs: number }[];
  slowest: ActionRow[];
  failed: ActionRow[];
}

export function summary(store: TelemetryStore, sessionRef: string, scope: Scope = {}): SessionSummary {
  const id = resolveSession(store, sessionRef, scope);
  const session = sessions(store, { id })[0]!;
  const first = store.db.prepare(`SELECT text FROM events WHERE session_id = ? AND type = 'user_prompt' ORDER BY seq LIMIT 1`).get(id) as { text: string } | undefined;
  const byTool = store.db
    .prepare(
      `SELECT tool, COUNT(*) AS count, SUM(is_error) AS errors, COALESCE(SUM(duration_ms), 0) AS totalMs
       FROM actions WHERE session_id = ? GROUP BY tool ORDER BY count DESC, tool`,
    )
    .all(id) as { tool: string; count: number; errors: number; totalMs: number }[];
  const orphaned = (store.db.prepare(`SELECT COUNT(*) AS n FROM actions WHERE session_id = ? AND status = 'orphaned'`).get(id) as { n: number }).n;
  const rows = (sql: string) => (store.db.prepare(sql).all(id) as Record<string, unknown>[]).map(actionRow);
  return {
    session,
    firstPrompt: first?.text.slice(0, 500) ?? '',
    actions: byTool.reduce((n, t) => n + t.count, 0),
    errors: byTool.reduce((n, t) => n + t.errors, 0),
    orphaned,
    totalActionMs: byTool.reduce((n, t) => n + t.totalMs, 0),
    byTool,
    slowest: rows(`SELECT * FROM actions WHERE session_id = ? AND duration_ms IS NOT NULL ORDER BY duration_ms DESC LIMIT 5`),
    failed: rows(`SELECT * FROM actions WHERE session_id = ? AND is_error = 1 ORDER BY start_seq LIMIT 10`),
  };
}

export interface SearchHit {
  kind: 'prompt' | 'action';
  sessionId: string;
  at: string;
  /** An action id for `kind: 'action'`; the event seq for a prompt. */
  ref: string;
  text: string;
}

/** Literal, case-insensitive search over prompts and over actions' args and results. */
export function search(store: TelemetryStore, text: string, o: Scope & { limit?: number } = {}): SearchHit[] {
  if (!text.trim()) throw new TelemetryQueryError(400, 'text is required');
  const limit = limitOf(o.limit, 30);
  const p = like(text);
  const s = inScope(o);
  const scoped = s.where.length ? `AND ${s.where.join(' AND ')}` : '';
  const prompts = store.db
    .prepare(
      `SELECT e.session_id, e.ts, e.seq, e.text FROM events e
       WHERE e.type = 'user_prompt' AND e.text LIKE ? ESCAPE '\\' ${scoped} ORDER BY e.seq DESC LIMIT ?`,
    )
    .all(p, ...s.args, limit) as { session_id: string; ts: number; seq: number; text: string }[];
  const acts = store.db
    .prepare(
      `SELECT id, session_id, started_at, summary FROM actions a
       WHERE (a.input LIKE ? ESCAPE '\\' OR a.result LIKE ? ESCAPE '\\') ${scoped} ORDER BY a.start_seq DESC LIMIT ?`,
    )
    .all(p, p, ...s.args, limit) as { id: string; session_id: string; started_at: number | null; summary: string }[];
  const hits: SearchHit[] = [
    ...prompts.map((r): SearchHit => ({ kind: 'prompt', sessionId: r.session_id, at: iso(r.ts)!, ref: String(r.seq), text: r.text.slice(0, 200) })),
    ...acts.map((r): SearchHit => ({ kind: 'action', sessionId: r.session_id, at: iso(r.started_at) ?? '', ref: r.id, text: r.summary })),
  ];
  return hits.sort((a, b) => b.at.localeCompare(a.at)).slice(0, limit);
}
