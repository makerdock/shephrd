import fs from 'node:fs';
import { DatabaseSync } from 'node:sqlite';
import { redact, redactDeep } from '../redact.ts';
import { cap, summarize, type TelemetryStore } from './store.ts';

/**
 * Ingest a project's atel history (`<project>/.atel/events.sqlite`, https://github.com/grahamhelton/atel, MIT) into the
 * telemetry store, read-only: the atel file is opened `readOnly` and never written. Sessions come in as `harness = 'atel'`
 * (the atel harness, pi / omp / codex, goes in `name`) with the id `atel:<atel session id>`; atel's events are mapped onto
 * ours, and tool events that share a `tool_call_id` are paired into actions the same way hooks are.
 *
 * atel's event `type` and `payload` are harness-specific and not a fixed vocabulary, so the mapping is by name and tolerant:
 * a type with "prompt" is a user prompt, one with "start"/"begin"/"propos" opens a tool call, one with "result"/"finish"/
 * "end"/"complete"/"output" closes it. Anything it can't place stays a plain event. Re-importing replaces a session's rows.
 */

const ATEL_FILE = ['.atel', 'events.sqlite'] as const;
const INPUT_CAP = 8 * 1024;
const RESULT_CAP = 16 * 1024;

export class AtelImportError extends Error {}

interface AtelSession {
  id: string;
  harness: string;
  source_session_id: string;
  working_directory: string;
  started_at: string;
  ended_at: string;
}
interface AtelEvent {
  sequence: number;
  received_at: string;
  type: string;
  tool_call_id: string;
  tool_name: string;
  payload: Uint8Array | string;
}

const ms = (iso: string, fallback = 0) => {
  const t = Date.parse(iso);
  return Number.isFinite(t) ? t : fallback;
};
const isResult = (type: string) => /result|finish|end|complete|output|done/i.test(type) && !/session/i.test(type);
const isPrompt = (type: string) => /prompt|user[_.-]?message/i.test(type);

function parsePayload(p: Uint8Array | string): unknown {
  const text = typeof p === 'string' ? p : Buffer.from(p).toString('utf8');
  try {
    return JSON.parse(text);
  } catch {
    return text;
  }
}

/** The first string under a conventional key, for a prompt's text. */
function textOf(v: unknown): string {
  if (typeof v === 'string') return v;
  if (v && typeof v === 'object') {
    const o = v as Record<string, unknown>;
    for (const k of ['prompt', 'text', 'message', 'content', 'input']) {
      if (typeof o[k] === 'string') return o[k];
      if (o[k] && typeof o[k] === 'object') {
        const inner = textOf(o[k]);
        if (inner) return inner;
      }
    }
  }
  return '';
}

const jsonText = (v: unknown) => (typeof v === 'string' ? v : JSON.stringify(v));

/** Import `<projectRoot>/.atel/events.sqlite` as `project`. Returns what came in. */
export function importAtel(store: TelemetryStore, projectRoot: string, project: string): { sessions: number; events: number; actions: number } {
  const file = [projectRoot, ...ATEL_FILE].join('/');
  if (!fs.existsSync(file)) throw new AtelImportError(`No atel database at ${file}.`);
  const src = new DatabaseSync(file, { readOnly: true });
  try {
    const tables = new Set((src.prepare(`SELECT name FROM sqlite_schema WHERE type = 'table'`).all() as { name: string }[]).map((t) => t.name));
    if (!tables.has('sessions') || !tables.has('events')) throw new AtelImportError(`${file} has no atel sessions/events tables (a different schema version?).`);
    const sessions = src.prepare('SELECT * FROM sessions').all() as unknown as AtelSession[];
    const total = { sessions: 0, events: 0, actions: 0 };
    for (const s of sessions) {
      const events = src.prepare('SELECT * FROM events WHERE session_id = ? ORDER BY sequence').all(s.id) as unknown as AtelEvent[];
      const n = importSession(store, project, s, events);
      total.sessions++;
      total.events += n.events;
      total.actions += n.actions;
    }
    return total;
  } finally {
    src.close();
  }
}

function importSession(store: TelemetryStore, project: string, s: AtelSession, events: AtelEvent[]): { events: number; actions: number } {
  const id = `atel:${s.id}`;
  const started = ms(s.started_at, Date.now());
  const last = events.length ? ms(events[events.length - 1]!.received_at, started) : started;
  const db = store.db;
  let nEvents = 0;
  let nActions = 0;
  db.exec('BEGIN IMMEDIATE');
  try {
    db.prepare('DELETE FROM actions WHERE session_id = ?').run(id);
    db.prepare('DELETE FROM events WHERE session_id = ?').run(id);
    db.prepare('DELETE FROM sessions WHERE id = ?').run(id);
    db.prepare(
      `INSERT INTO sessions (id, project, workspace, harness, source_session_id, name, cwd, started_at, ended_at, last_event_at)
       VALUES (?, ?, '', 'atel', ?, ?, ?, ?, ?, ?)`,
    ).run(id, project, s.source_session_id || s.id, s.harness, s.working_directory, started, s.ended_at ? ms(s.ended_at) : null, last);
    const addEvent = db.prepare('INSERT INTO events (session_id, ts, type, tool_use_id, tool, text) VALUES (?, ?, ?, ?, ?, ?)');
    for (const e of events) {
      const ts = ms(e.received_at, started);
      const payload = redactDeep(parsePayload(e.payload));
      const callId = e.tool_call_id;
      if (callId && e.tool_name) {
        const actionId = `${id}:${callId}`;
        const open = db.prepare('SELECT status FROM actions WHERE id = ?').get(actionId) as { status: string } | undefined;
        if (isResult(e.type)) {
          const failed = /error|fail/i.test(e.type) || (payload && typeof payload === 'object' && (payload as Record<string, unknown>).is_error === true);
          const seq = Number(addEvent.run(id, ts, 'tool_end', e.tool_name, callId, failed ? 'error' : 'ok').lastInsertRowid);
          const result = cap(redact(jsonText(payload)), RESULT_CAP);
          if (open) {
            db.prepare(`UPDATE actions SET result = ?, status = ?, is_error = ?, finished_at = ?, duration_ms = ? - COALESCE(started_at, ?), end_seq = ? WHERE id = ?`).run(
              result, failed ? 'error' : 'ok', failed ? 1 : 0, ts, ts, ts, seq, actionId,
            );
          } else {
            db.prepare(
              `INSERT INTO actions (id, session_id, project, harness, tool_use_id, tool, summary, input, result, status, is_error, started_at, finished_at, start_seq, end_seq)
               VALUES (?, ?, ?, 'atel', ?, ?, '', '', ?, ?, ?, ?, ?, ?, ?)`,
            ).run(actionId, id, project, callId, e.tool_name, result, failed ? 'error' : 'ok', failed ? 1 : 0, ts, ts, seq, seq);
            nActions++;
          }
          nEvents++;
        } else {
          const summary = redact(summarize(e.tool_name, payload && typeof payload === 'object' ? ((payload as Record<string, unknown>).args ?? (payload as Record<string, unknown>).input ?? payload) : payload));
          const seq = Number(addEvent.run(id, ts, 'tool_start', e.tool_name, callId, summary).lastInsertRowid);
          nEvents++;
          if (!open) {
            db.prepare(
              `INSERT INTO actions (id, session_id, project, harness, tool_use_id, tool, summary, input, status, started_at, start_seq)
               VALUES (?, ?, ?, 'atel', ?, ?, ?, ?, 'open', ?, ?)`,
            ).run(actionId, id, project, callId, e.tool_name, summary, cap(redact(jsonText(payload)), INPUT_CAP), ts, seq);
            nActions++;
          }
        }
        continue;
      }
      if (isPrompt(e.type)) addEvent.run(id, ts, 'user_prompt', '', '', cap(redact(textOf(payload)), 8 * 1024));
      else if (/session.*(start|begin)/i.test(e.type)) addEvent.run(id, ts, 'session_start', '', '', '');
      else if (/session.*(end|stop)/i.test(e.type)) addEvent.run(id, ts, 'session_stop', '', '', '');
      else addEvent.run(id, ts, e.type, '', '', '');
      nEvents++;
    }
    db.prepare(`UPDATE actions SET status = 'orphaned' WHERE session_id = ? AND status = 'open'`).run(id);
    db.exec('COMMIT');
  } catch (err) {
    db.exec('ROLLBACK');
    throw err;
  }
  return { events: nEvents, actions: nActions };
}
