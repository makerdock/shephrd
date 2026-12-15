import fs from 'node:fs';
import path from 'node:path';
import { DatabaseSync, type SQLInputValue } from 'node:sqlite';
import { config } from '../config.ts';
import { redact, redactDeep } from '../redact.ts';
import { readTelemetrySettings } from './settings.ts';

/**
 * The agent telemetry store: `<dataDir>/telemetry.sqlite`, its own database (not `shephrd.db`) so a hook's write per tool call
 * never contends with the app's state and the whole record can be copied, queried read-only or deleted on its own. One file for
 * every project, with a `project` column (the Workspace's name), so a Workspace's Sessions are queried together.
 *
 * Shape (after atel's Project → Session → Event → Action): `sessions` hold one Claude Code (or imported) session; `events` are
 * the ordered, light record of what happened (session start, prompt, tool started / finished, stop); `actions` pair a tool's
 * start and finish into one row with its redacted args, capped result, error flag and duration. Heavy text lives in `actions`
 * only. Everything written is redacted (redact.ts) and capped first. Nothing here leaves the machine.
 */

export const TELEMETRY_FILE = 'telemetry.sqlite';
const INPUT_CAP = 8 * 1024;
const RESULT_CAP = 16 * 1024;
const PROMPT_CAP = 8 * 1024;

const MIGRATIONS: string[] = [
  `
  CREATE TABLE sessions (
    id TEXT PRIMARY KEY,
    project TEXT NOT NULL,
    workspace TEXT NOT NULL DEFAULT '',
    harness TEXT NOT NULL,
    source_session_id TEXT NOT NULL DEFAULT '',
    pane_id TEXT NOT NULL DEFAULT '',
    name TEXT NOT NULL DEFAULT '',
    cwd TEXT NOT NULL DEFAULT '',
    branch TEXT NOT NULL DEFAULT '',
    started_at INTEGER NOT NULL,
    ended_at INTEGER,
    last_event_at INTEGER NOT NULL
  );
  CREATE INDEX sessions_project ON sessions(project, started_at DESC);
  CREATE TABLE events (
    seq INTEGER PRIMARY KEY AUTOINCREMENT,
    session_id TEXT NOT NULL,
    ts INTEGER NOT NULL,
    type TEXT NOT NULL,
    tool_use_id TEXT NOT NULL DEFAULT '',
    tool TEXT NOT NULL DEFAULT '',
    text TEXT NOT NULL DEFAULT ''
  );
  CREATE INDEX events_session ON events(session_id, seq);
  CREATE TABLE actions (
    id TEXT PRIMARY KEY,
    session_id TEXT NOT NULL,
    project TEXT NOT NULL,
    harness TEXT NOT NULL,
    tool_use_id TEXT NOT NULL DEFAULT '',
    tool TEXT NOT NULL,
    summary TEXT NOT NULL DEFAULT '',
    input TEXT NOT NULL DEFAULT '',
    result TEXT,
    status TEXT NOT NULL,
    is_error INTEGER NOT NULL DEFAULT 0,
    started_at INTEGER,
    finished_at INTEGER,
    duration_ms INTEGER,
    start_seq INTEGER NOT NULL,
    end_seq INTEGER
  );
  CREATE INDEX actions_session ON actions(session_id, start_seq);
  CREATE INDEX actions_project ON actions(project, start_seq DESC);
  CREATE INDEX actions_tool ON actions(tool);
  `,
  // Who a session belongs to, so a query can be held to what its caller may read (query.ts `Scope`).
  `
  ALTER TABLE sessions ADD COLUMN orchestrator TEXT NOT NULL DEFAULT '';
  CREATE INDEX sessions_workspace ON sessions(workspace, orchestrator);
  `,
];

export type ActionStatus = 'open' | 'ok' | 'error' | 'orphaned';

/** One Claude Code hook, as the hook script posts it and the route resolves it (project, pane, branch). */
export interface HookRecord {
  event: string;
  sessionId: string;
  ts?: number;
  project: string;
  /** The Workspace's id: what queries and retention go by (two Workspaces can share a name). */
  workspace?: string;
  /** The Project or Session (an Orchestrator id) the pane belongs to. */
  orchestrator?: string;
  harness?: string;
  paneId?: string;
  name?: string;
  cwd?: string;
  branch?: string;
  tool?: string;
  toolUseId?: string;
  toolInput?: unknown;
  toolResponse?: unknown;
  isError?: boolean;
  prompt?: string;
  /** The hook's own one-line summary of the call, when it sent one (the args may be cut). */
  summary?: string;
}

/** Keep the head and the tail of a long text: the start says what ran, the end says how it finished. */
export function cap(text: string, max: number): string {
  if (text.length <= max) return text;
  const head = Math.floor(max * 0.6);
  const tail = max - head;
  return `${text.slice(0, head)}\n…[${text.length - max} chars cut]…\n${text.slice(text.length - tail)}`;
}

const asText = (v: unknown): string => {
  if (v === undefined || v === null) return '';
  return typeof v === 'string' ? v : JSON.stringify(v);
};

/**
 * `redact`, also for JSON quoted inside a text (a transcript line, a shell command): there `"password":"x"` reads
 * `\"password\":\"x\"`, which the named-value rules don't match, and a quoted
 * newline (`\nDB_PASSWORD=`) hides where the name starts. Unquoted only when that finds a secret.
 */
export function redactText(text: string): string {
  const clean = redact(text);
  if (!clean.includes('\\')) return clean;
  const plain = clean.replace(/\\+(["'nrt])/g, (_m, c: string) => ({ n: '\n', r: '\r', t: '\t' })[c] ?? c);
  const redacted = redact(plain);
  return redacted === plain ? clean : redacted;
}

/** `redactText` over every string in a JSON value. */
function redactStrings(v: unknown): unknown {
  if (typeof v === 'string') return redactText(v);
  if (Array.isArray(v)) return v.map(redactStrings);
  if (v && typeof v === 'object') return Object.fromEntries(Object.entries(v).map(([k, x]) => [k, redactStrings(x)]));
  return v;
}

/** One line saying what a tool call was about: the command, the file, the pattern, the subagent's job. */
export function summarize(tool: string, input: unknown): string {
  if (!input || typeof input !== 'object') return typeof input === 'string' ? input.replace(/\s+/g, ' ').slice(0, 300) : '';
  const o = input as Record<string, unknown>;
  const first = o.command ?? o.file_path ?? o.notebook_path ?? o.pattern ?? o.url ?? o.query ?? o.description ?? o.prompt;
  if (typeof first === 'string') return first.replace(/\s+/g, ' ').slice(0, 300);
  return `${tool} ${JSON.stringify(o)}`.slice(0, 300);
}

export class TelemetryStore {
  readonly db: DatabaseSync;
  readonly file: string;

  constructor(file: string, opts: { readOnly?: boolean } = {}) {
    this.file = file;
    if (opts.readOnly) {
      this.db = new DatabaseSync(file, { readOnly: true });
      this.db.exec(`PRAGMA busy_timeout = 5000;`);
      return;
    }
    fs.mkdirSync(path.dirname(file), { recursive: true });
    this.db = new DatabaseSync(file);
    this.db.exec(`PRAGMA busy_timeout = 5000;`);
    this.db.exec(`PRAGMA journal_mode = WAL;`);
    this.migrate();
  }

  private migrate() {
    const row = this.db.prepare('PRAGMA user_version').get() as { user_version: number };
    for (let v = row.user_version; v < MIGRATIONS.length; v++) {
      this.db.exec('BEGIN IMMEDIATE');
      try {
        this.db.exec(MIGRATIONS[v]!);
        this.db.exec(`PRAGMA user_version = ${v + 1}`);
        this.db.exec('COMMIT');
      } catch (err) {
        this.db.exec('ROLLBACK');
        throw err;
      }
    }
  }

  close() {
    this.db.close();
  }

  private addEvent(sessionId: string, ts: number, type: string, tool = '', toolUseId = '', text = ''): number {
    const r = this.db
      .prepare('INSERT INTO events (session_id, ts, type, tool_use_id, tool, text) VALUES (?, ?, ?, ?, ?, ?)')
      .run(sessionId, ts, type, toolUseId, tool, text);
    return Number(r.lastInsertRowid);
  }

  /** Create the session on first sight; later events fill in a branch or name that arrived late and move `last_event_at`. */
  ensureSession(r: HookRecord, ts: number) {
    this.db
      .prepare(
        `INSERT INTO sessions (id, project, workspace, orchestrator, harness, source_session_id, pane_id, name, cwd, branch, started_at, last_event_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
         ON CONFLICT(id) DO UPDATE SET
           last_event_at = MAX(last_event_at, excluded.last_event_at),
           branch = CASE WHEN branch = '' THEN excluded.branch ELSE branch END,
           name = CASE WHEN name = '' THEN excluded.name ELSE name END,
           ended_at = NULL`,
      )
      .run(r.sessionId, r.project, r.workspace ?? '', r.orchestrator ?? '', r.harness ?? 'claude', r.sessionId, r.paneId ?? '', r.name ?? '', r.cwd ?? '', r.branch ?? '', ts, ts);
  }

  /**
   * Record one hook. Tool start and finish are paired by `tool_use_id` into one action; a finish with no start is stored as a
   * complete action (started = finished), a start that never finishes is `orphaned` when the turn stops.
   */
  ingest(r: HookRecord): void {
    if (!r.sessionId || !r.project) return;
    const ts = r.ts ?? Date.now();
    const tool = r.tool ?? '';
    this.db.exec('BEGIN IMMEDIATE');
    try {
      switch (r.event) {
        case 'SessionStart':
          this.ensureSession(r, ts);
          this.addEvent(r.sessionId, ts, 'session_start');
          break;
        case 'UserPromptSubmit': {
          this.ensureSession(r, ts);
          this.addEvent(r.sessionId, ts, 'user_prompt', '', '', cap(redactText(r.prompt ?? ''), PROMPT_CAP));
          break;
        }
        case 'PreToolUse': {
          this.ensureSession(r, ts);
          const input = this.clean(r.toolInput, INPUT_CAP);
          const id = r.toolUseId || `${tool}:${ts}`;
          const seq = this.addEvent(r.sessionId, ts, 'tool_start', tool, id, this.summaryOf(r));
          this.db
            .prepare(
              `INSERT OR IGNORE INTO actions (id, session_id, project, harness, tool_use_id, tool, summary, input, status, started_at, start_seq)
               VALUES (?, ?, ?, ?, ?, ?, ?, ?, 'open', ?, ?)`,
            )
            .run(`${r.sessionId}:${id}`, r.sessionId, r.project, r.harness ?? 'claude', id, tool, this.summaryOf(r), input, ts, seq);
          break;
        }
        case 'PostToolUse':
        case 'PostToolUseFailure': {
          this.ensureSession(r, ts);
          const failed = r.event === 'PostToolUseFailure' || r.isError === true;
          const status: ActionStatus = failed ? 'error' : 'ok';
          const result = this.clean(r.toolResponse, RESULT_CAP);
          const open = this.findOpen(r.sessionId, tool, r.toolUseId);
          const id = open?.tool_use_id || r.toolUseId || `${tool}:${ts}`;
          const seq = this.addEvent(r.sessionId, ts, 'tool_end', tool, id, failed ? 'error' : 'ok');
          if (open) {
            this.db
              .prepare(`UPDATE actions SET result = ?, status = ?, is_error = ?, finished_at = ?, duration_ms = ? - COALESCE(started_at, ?), end_seq = ? WHERE id = ?`)
              .run(result, status, failed ? 1 : 0, ts, ts, ts, seq, open.id);
          } else {
            const input = this.clean(r.toolInput, INPUT_CAP);
            this.db
              .prepare(
                `INSERT OR IGNORE INTO actions (id, session_id, project, harness, tool_use_id, tool, summary, input, result, status, is_error, started_at, finished_at, start_seq, end_seq)
                 VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
              )
              .run(`${r.sessionId}:${id}`, r.sessionId, r.project, r.harness ?? 'claude', id, tool, this.summaryOf(r), input, result, status, failed ? 1 : 0, ts, ts, seq, seq);
          }
          break;
        }
        case 'Stop': {
          this.ensureSession(r, ts);
          this.db.prepare(`UPDATE actions SET status = 'orphaned' WHERE session_id = ? AND status = 'open'`).run(r.sessionId);
          this.db.prepare('UPDATE sessions SET ended_at = ? WHERE id = ?').run(ts, r.sessionId);
          this.addEvent(r.sessionId, ts, 'session_stop');
          this.prune();
          break;
        }
        default:
          break;
      }
      this.db.exec('COMMIT');
    } catch (err) {
      this.db.exec('ROLLBACK');
      throw err;
    }
  }

  private summaryOf(r: HookRecord): string {
    return redactText(r.summary ?? summarize(r.tool ?? '', r.toolInput)).replace(/\s+/g, ' ').slice(0, 300);
  }

  /** The action this finish belongs to: by `tool_use_id` (also one a Stop already orphaned: it did finish), else the newest open one of the same tool (a hook without ids). */
  private findOpen(sessionId: string, tool: string, toolUseId?: string): { id: string; tool_use_id: string } | undefined {
    if (toolUseId) {
      return this.db.prepare(`SELECT id, tool_use_id FROM actions WHERE session_id = ? AND tool_use_id = ? AND status IN ('open', 'orphaned')`).get(sessionId, toolUseId) as
        | { id: string; tool_use_id: string }
        | undefined;
    }
    return this.db
      .prepare(`SELECT id, tool_use_id FROM actions WHERE session_id = ? AND tool = ? AND status = 'open' ORDER BY start_seq DESC LIMIT 1`)
      .get(sessionId, tool) as { id: string; tool_use_id: string } | undefined;
  }

  /** Redact, serialize and cap a tool's args or result. */
  private clean(v: unknown, max: number): string {
    return cap(redact(asText(redactStrings(redactDeep(v)))), max);
  }

  /**
   * Retention: per Workspace (per project for imported history, which has none), keep the newest `keepSessions` sessions and drop any whose last event is older than `keepDays`;
   * their events and actions go with them. Returns the number of sessions removed.
   */
  prune(now = Date.now(), limits = readTelemetrySettings()): number {
    const cutoff = now - limits.keepDays * 86_400_000;
    const old = this.db
      .prepare(
        `SELECT id FROM sessions WHERE last_event_at < ?
         UNION
         SELECT id FROM (
           SELECT id, ROW_NUMBER() OVER (PARTITION BY CASE WHEN workspace = '' THEN 'project:' || project ELSE workspace END ORDER BY last_event_at DESC, id DESC) AS rn FROM sessions
         ) WHERE rn > ?`,
      )
      .all(cutoff, limits.keepSessions) as { id: string }[];
    if (!old.length) return 0;
    const bind = (sql: string) => this.db.prepare(sql);
    for (const { id } of old) {
      bind('DELETE FROM actions WHERE session_id = ?').run(id);
      bind('DELETE FROM events WHERE session_id = ?').run(id);
      bind('DELETE FROM sessions WHERE id = ?').run(id);
    }
    return old.length;
  }

  /** Run an arbitrary statement (the importer and tests). */
  run(sql: string, ...params: SQLInputValue[]) {
    return this.db.prepare(sql).run(...params);
  }
}

let shared: TelemetryStore | null = null;

/** The server's store, opened on first use. */
export function telemetryStore(): TelemetryStore {
  shared ??= new TelemetryStore(path.join(config.dataDir, TELEMETRY_FILE));
  return shared;
}

/** The store for reading only (the CLI): null when nothing has been recorded yet. */
export function openTelemetryReadOnly(dataDir = config.dataDir): TelemetryStore | null {
  const file = path.join(dataDir, TELEMETRY_FILE);
  return fs.existsSync(file) ? new TelemetryStore(file, { readOnly: true }) : null;
}
