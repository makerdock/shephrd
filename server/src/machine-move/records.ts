import { createHash, randomBytes } from 'node:crypto';
import type { MigrationExclusion, MigrationImportResult, MigrationManifest, MigrationRecords, MigrationTable, RequestRecord } from '@shephrd/shared';
import { fingerprint, HASH_MODEL, hashEmbed, toBlob } from '../memory/embed.ts';
import { insertText, isForgotten } from '../memory/memory.ts';
import { redactDeep } from '../redact.ts';
import { db } from '../store/db.ts';
import { idLookup, mapDeep, type IdLookup } from './ids.ts';
import { COLUMNS, readManifest } from './manifest.ts';

/**
 * A Workspace's rows out of the source database and into the destination's. Reads the tables in full (the app's own
 * lists are capped). The import is one transaction with a `migration_imports` row, so it lands whole or not at all and
 * running it again writes nothing.
 */

db.exec(`CREATE TABLE IF NOT EXISTS migration_imports (
  export_id TEXT PRIMARY KEY, workspace_id TEXT NOT NULL, source TEXT NOT NULL, manifest TEXT NOT NULL, result TEXT NOT NULL, at INTEGER NOT NULL
)`);
try {
  db.exec(`ALTER TABLE migration_imports ADD COLUMN source_workspace TEXT`);
} catch {
  // Already there.
}
db.exec(`CREATE TABLE IF NOT EXISTS migration_handoffs (
  closed_id TEXT PRIMARY KEY, export_id TEXT NOT NULL, text TEXT NOT NULL, delivered_at INTEGER
)`);

type Row = Record<string, unknown>;
const has = (table: string) => !!db.prepare(`SELECT 1 FROM sqlite_master WHERE name = ?`).get(table);
const all = (sql: string, ...args: (string | number)[]) => db.prepare(sql).all(...args) as Row[];

/** Places in text that differ between machines: the checkout, the worktrees folder, the home folder. */
export interface Places {
  root: string | null;
  worktrees: string | null;
  home: string;
}
const PLACE = /\{\{shephrd:(root|worktrees|home)\}\}/g;
const escapeRe = (s: string) => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');

export function placesOut(places: Places): (s: string) => string {
  const known = (['root', 'worktrees', 'home'] as const).filter((k) => places[k]).sort((a, b) => places[b]!.length - places[a]!.length);
  const rules = known.map((k) => [new RegExp(`${escapeRe(places[k]!)}(?![\\w.-])`, 'g'), `{{shephrd:${k}}}`] as const);
  return (s) => rules.reduce((t, [re, to]) => t.replace(re, () => to), s);
}
export const placesIn = (places: Places) => (s: string) => s.replace(PLACE, (_m, k: keyof Places) => places[k] ?? places.home);

function deepText<T>(v: T, fn: (s: string) => string): T {
  if (typeof v === 'string') return fn(v) as T;
  if (Array.isArray(v)) return v.map((x) => deepText(x, fn)) as T;
  if (v && typeof v === 'object') return Object.fromEntries(Object.entries(v).map(([k, x]) => [k, deepText(x, fn)])) as T;
  return v;
}

/** Runs `fn` over a row, and over the document inside its `json` / `key` column as an object (never as text). */
function throughRow(row: Row, fn: <T>(v: T) => T): Row {
  const out: Row = {};
  for (const [k, v] of Object.entries(row)) {
    if ((k === 'json' || k === 'key') && typeof v === 'string') {
      let doc: unknown;
      try {
        doc = JSON.parse(v);
      } catch {
        out[k] = fn(v);
        continue;
      }
      out[k] = JSON.stringify(fn(doc));
    } else out[k] = fn(v);
  }
  return out;
}

const editJson = (row: Row, fn: (doc: Row) => void): Row => {
  const doc = JSON.parse(String(row.json)) as Row;
  fn(doc);
  return { ...row, json: JSON.stringify(doc) };
};

/** A Session that is open on the source. It arrives closed and reopenable, with no harness conversation to resume. */
export interface LiveSession {
  orchestratorId: string;
  name: string;
  agentKind: string;
  cwd: string;
  branch: string | null;
  isWorktree: boolean;
  requestId: string | null;
  kind: string | null;
}

const BY_WORKSPACE: MigrationTable[] = ['requests', 'plans', 'list_items', 'closed_sessions', 'artifacts', 'reminders', 'meetings', 'feedback_reports', 'attention_snoozed', 'attention_cleared', 'attention_settled', 'attention_done'];

/** Tables about the running machine, rebuilt by it. Counted into the exclusions. */
const LOCAL_TABLES: [table: string, column: string, reason: string][] = [
  ['workspace_agents', 'workspace_id', 'resumes a conversation that only exists on this machine'],
  ['session_health', 'workspace_id', 'rebuilt from live Sessions'],
  ['session_liveness', 'workspace_id', 'rebuilt from live Sessions'],
  ['agent_watches', 'workspace_id', 'watches live panes on this machine; start them again there'],
  ['workspace_standups', 'workspace_id', 'rewritten on the new machine'],
  ['routines', 'workspace_id', 'watches a live Session; add it again once the Session is open'],
  ['attention_recovery', 'workspace_id', 'a recovery run belongs to a live Session here'],
];

export interface ExportedRecords {
  records: MigrationRecords[];
  ids: MigrationManifest['ids'];
  exclusions: MigrationExclusion[];
}

export function exportRecords(workspaceId: string, places: Places, live: LiveSession[] = [], now = Date.now()): ExportedRecords {
  // One read snapshot: a report landing halfway must not leave a plan without its request.
  db.exec('BEGIN');
  try {
    return collect(workspaceId, places, live, now);
  } finally {
    db.exec('COMMIT');
  }
}

function collect(workspaceId: string, places: Places, live: LiveSession[], now: number): ExportedRecords {
  const rows = new Map<MigrationTable, Row[]>();
  const pick = (t: MigrationTable) => COLUMNS[t].join(', ');
  const exclusions: MigrationExclusion[] = [];
  for (const t of BY_WORKSPACE) rows.set(t, has(t) ? all(`SELECT ${pick(t)} FROM ${t} WHERE workspace_id = ? ORDER BY 1`, workspaceId) : []);
  rows.set('feed', has('feed') ? all(`SELECT ${pick('feed')} FROM feed WHERE namespace_id = ? ORDER BY id`, workspaceId) : []);

  const health = rows.get('reminders')!.filter((r) => (JSON.parse(String(r.json)) as Row).builtin);
  if (health.length) exclusions.push({ what: 'Built-in reminders', count: health.length, reason: 'the new machine has its own' });
  rows.set('reminders', rows.get('reminders')!.filter((r) => !health.includes(r)));
  for (const [t, col, reason] of LOCAL_TABLES) {
    const n = has(t) ? Number(all(`SELECT count(*) AS n FROM ${t} WHERE ${col} = ?`, workspaceId)[0]!.n) : 0;
    if (n) exclusions.push({ what: t, count: n, reason });
  }

  // The same conversation can't be resumed elsewhere, so no resume id leaves the machine.
  const closed = rows.get('closed_sessions')!.map((r) => editJson(r, (d) => (d.agentSessionId = null)));
  for (const s of live) {
    const id = `cs_${randomBytes(4).toString('hex')}`;
    const doc = { id, workspaceId, name: s.name, orchestratorId: s.orchestratorId, agentKind: s.agentKind, agentSessionId: null, cwd: s.cwd, branch: s.branch, isWorktree: s.isWorktree, worktreeKept: true, kept: [], requestId: s.requestId, kind: s.kind, prs: [], reason: 'Moved from another machine', auto: false, closedAt: now };
    closed.push({ id, workspace_id: workspaceId, closed_at: now, reopened_at: null, reopened_as: null, json: JSON.stringify(doc) });
  }
  rows.set('closed_sessions', closed);

  const orchestrators = new Set<string>();
  for (const t of ['plans', 'list_items', 'artifacts', 'feed', 'feedback_reports', 'attention_snoozed'] as const) for (const r of rows.get(t)!) if (r.orchestrator_id) orchestrators.add(String(r.orchestrator_id));
  for (const r of closed) orchestrators.add(String((JSON.parse(String(r.json)) as Row).orchestratorId));
  for (const r of rows.get('requests')!) for (const s of ((JSON.parse(String(r.json)) as Row).sessions ?? []) as Row[]) if (s.orchestratorId) orchestrators.add(String(s.orchestratorId));
  orchestrators.delete('null');

  const idsOf = (t: MigrationTable) => rows.get(t)!.map((r) => String(r.id));
  rows.set('artifact_actions', has('artifact_actions') ? idsOf('artifacts').flatMap((id) => all(`SELECT ${pick('artifact_actions')} FROM artifact_actions WHERE id = ?`, id)) : []);
  rows.set('alignments', has('alignments') ? [...orchestrators].flatMap((id) => all(`SELECT ${pick('alignments')} FROM alignments WHERE orchestrator_id = ?`, id)) : []);

  // Dismissals have no Workspace column: they belong to this one when an id of it stands in the card's id.
  const mine = new Set<string>([workspaceId, ...orchestrators, ...idsOf('requests'), ...idsOf('closed_sessions'), ...idsOf('feedback_reports')]);
  const names: IdLookup = (t) => (mine.has(t) || t.startsWith(`${workspaceId}:`) ? '\0' : undefined);
  rows.set('attention_dismissed', has('attention_dismissed') ? all(`SELECT ${pick('attention_dismissed')} FROM attention_dismissed`).filter((r) => mapDeep(String(r.id), names) !== r.id) : []);

  const memory = all(
    `SELECT x.id AS local, m.text, x.kind, x.ref, x.ts, x.importance, x.status, x.hits, x.last_hit, x.merged_into
     FROM memory_meta x JOIN memory m ON m.rowid = x.id WHERE x.workspace_id = ? ORDER BY x.id`, workspaceId);
  rows.set('memory', memory);

  const out = placesOut(places);
  const clean = <T>(v: T): T => deepText(redactDeep(v), out);
  const ids = {
    orchestrators: [...orchestrators].sort(),
    requests: idsOf('requests'),
    closedSessions: idsOf('closed_sessions'),
    artifacts: idsOf('artifacts'),
    other: (['reminders', 'meetings', 'alignments', 'feedback_reports'] as const).flatMap(idsOf),
  };
  const records = [...rows].filter(([, r]) => r.length).map(([table, r]) => ({ table, rows: r.map((row) => throughRow(row, clean)) }));
  return { records, ids, exclusions };
}

export interface ImportTarget {
  workspaceId: string;
  places: Places;
  /** Writes the Workspace's playbook override when it has none; false when one was already there. */
  addPlaybook: (text: string) => boolean;
  /** Edits a closed Session as it lands (its branch may have another name here). Its ids and paths are this machine's. */
  closed?: (doc: Row) => void;
  /** Added to a handoff's end, by its closed Session as it lands: where its uncommitted work was kept. */
  handoffNote?: (doc: Row) => string;
}

/** Another export of the same source Workspace was imported here: a second one would bring every record twice. */
export function importedEarlier(source: string, sourceWorkspace: string, exportId: string): boolean {
  return !!db.prepare(`SELECT 1 FROM migration_imports WHERE source = ? AND source_workspace = ? AND export_id != ?`).get(source, sourceWorkspace, exportId);
}

/** What an import of this export wrote, and the manifest it came from; null when it hasn't landed. */
export function importOf(exportId: string): { workspaceId: string; manifest: string; result: MigrationImportResult } | null {
  const row = db.prepare(`SELECT workspace_id, manifest, result FROM migration_imports WHERE export_id = ?`).get(exportId) as { workspace_id: string; manifest: string; result: string } | undefined;
  return row ? { workspaceId: row.workspace_id, manifest: row.manifest, result: JSON.parse(row.result) as MigrationImportResult } : null;
}

/** The ids and places of `m` on this machine, over any value. */
export function mover(m: MigrationManifest, target: Pick<ImportTarget, 'workspaceId' | 'places'>): <T>(v: T) => T {
  const map = idLookup(m.exportId, m.workspace.id, target.workspaceId, Object.values(m.ids).flat());
  const back = placesIn(target.places);
  // A short Workspace id is left alone in prose (ids.ts), but in the path of a file that moved it is never just a word.
  const dirs = (['uploads', 'artifacts'] as const).map((d) => [`/${d}/${m.workspace.id}/`, `/${d}/${target.workspaceId.replace(/[^A-Za-z0-9_-]/g, '_')}/`] as const);
  const text = (s: string) => dirs.reduce((t, [from, to]) => t.replaceAll(from, to), back(s));
  // Redacted again here: the manifest is another machine's word for it.
  return (v) => deepText(mapDeep(redactDeep(v), map), text);
}

/**
 * Tables the running server takes rows out of by itself (attention prunes by age, when due, or when a Session is closed)
 * or at the user's word (a cancelled meeting). A row missing here later was still imported: the counts committed with the
 * import speak for these.
 */
const PRUNED: ReadonlySet<MigrationTable> = new Set(['attention_dismissed', 'attention_snoozed', 'attention_cleared', 'attention_settled', 'attention_done', 'meetings']);

/** Every row of `m` that stays, as table, column and the id it has here. */
export function* mappedIds(m: MigrationManifest, target: Pick<ImportTarget, 'workspaceId' | 'places'>): Generator<{ table: MigrationTable; where: Record<string, string | number> }> {
  const move = mover(m, target);
  for (const { table, rows } of m.records) {
    const keys = table === 'plans' || table === 'list_items' ? ['orchestrator_id'] : table === 'artifact_actions' ? ['id', 'version'] : table === 'memory' || table === 'feed' || PRUNED.has(table) ? [] : ['id'];
    if (!keys.length) continue;
    for (const raw of rows) {
      const row = throughRow(raw, move);
      yield { table, where: Object.fromEntries(keys.map((k) => [k, row[k] as string | number])) };
    }
  }
}

export function rowExists(table: MigrationTable, where: Record<string, string | number>): boolean {
  const cols = Object.keys(where);
  if (!has(table)) return false;
  return !!db.prepare(`SELECT 1 FROM ${table} WHERE ${cols.map((c) => `${c} = ?`).join(' AND ')}`).get(...Object.values(where));
}

export const handoffStored = (closedId: string) => !!db.prepare(`SELECT 1 FROM migration_handoffs WHERE closed_id = ?`).get(closedId);

export function importRecords(input: unknown, hash: string, target: ImportTarget, now = Date.now()): MigrationImportResult {
  const m = readManifest(input);
  db.exec('BEGIN IMMEDIATE');
  try {
    const prior = importOf(m.exportId);
    if (prior) {
      // The Workspace it landed in stands, even when the checkout is open under another id now.
      if (prior.manifest !== hash) throw new Error('This export was already imported with different contents.');
      db.exec('COMMIT');
      return { ...prior.result, replayed: true };
    }
    if (importedEarlier(m.source.serverId, m.workspace.id, m.exportId)) throw new Error('This project was already moved here in another export.');
    const result = write(m, target);
    // After every row: a file write can't be rolled back, and a retry after a failed commit finds the override already there.
    if (m.playbookOverride) result.playbookKept = !target.addPlaybook(redactDeep(m.playbookOverride));
    db.prepare(`INSERT INTO migration_imports (export_id, workspace_id, source, source_workspace, manifest, result, at) VALUES (?, ?, ?, ?, ?, ?, ?)`).run(m.exportId, target.workspaceId, m.source.serverId, m.workspace.id, hash, JSON.stringify(result), now);
    db.exec('COMMIT');
    return result;
  } catch (err) {
    db.exec('ROLLBACK');
    throw err;
  }
}

function write(m: MigrationManifest, target: ImportTarget): MigrationImportResult {
  const move = mover(m, target);
  const closed = new Map<string, Row>();
  const result: MigrationImportResult = { exportId: m.exportId, workspaceId: target.workspaceId, replayed: false, inserted: {}, memoriesKept: 0, playbookKept: false };
  for (const { table, rows } of m.records) {
    if (table === 'memory') {
      const n = writeMemory(rows.map((r) => throughRow(r, move)), target.workspaceId);
      result.inserted.memory = n.inserted;
      result.memoriesKept = n.kept;
      continue;
    }
    if (!has(table)) throw new Error(`This server has no ${table} table. Update Shephrd here.`);
    const cols = COLUMNS[table].filter((c) => rows.some((r) => r[c] !== undefined));
    const insert = db.prepare(`INSERT INTO ${table} (${cols.join(', ')}) VALUES (${cols.map(() => '?').join(', ')})`);
    for (const raw of rows) {
      let row = settle(table, throughRow(raw, move), target.workspaceId);
      if (table === 'closed_sessions') {
        row = editJson(row, (d) => {
          target.closed?.(d);
          closed.set(String(row.id), d);
        });
      }
      insert.run(...cols.map((c) => (row[c] ?? null) as string | number | null));
    }
    result.inserted[table] = rows.length;
  }
  for (const { rows } of m.records.filter((r) => r.table === 'attention_done')) keepQuestions(rows.map((r) => throughRow(r, move)), m.exportId, target.workspaceId);
  // With the rows or not at all: a replay writes nothing, so a handoff left for later would never come.
  for (const h of m.handoffs) {
    const id = move(h.closedSessionId);
    const doc = closed.get(id);
    db.prepare(`INSERT INTO migration_handoffs (closed_id, export_id, text) VALUES (?, ?, ?)`).run(id, m.exportId, move(h.text) + (doc ? (target.handoffNote?.(doc) ?? '') : ''));
  }
  return result;
}

/**
 * An "X is asking you" card lives only while its Session is open, and every imported Session is closed: the next rebuild
 * would drop the question. It becomes a pending decision, the kind of card that outlives a Session: answered in the
 * Workspace agent's chat, pointing at the closed Session. Nothing is sent to anyone.
 */
function keepQuestions(rows: Row[], exportId: string, workspaceId: string, now = Date.now()) {
  const pending = (all(`SELECT json FROM requests WHERE workspace_id = ? AND json LIKE '%"chat":{%'`, workspaceId).map((r) => JSON.parse(String(r.json))) as RequestRecord[])
    .filter((r) => r.chat?.kind === 'decision' && !r.chat.chosen && r.status === 'review');
  for (const row of rows) {
    const card = JSON.parse(String(row.json)) as { id?: unknown; title?: unknown; summary?: unknown; orchestratorId?: unknown; requestId?: unknown };
    const text = (v: unknown) => (typeof v === 'string' ? v : '');
    const [tab, title, summary] = [text(card.orchestratorId) || null, text(card.title), text(card.summary)];
    // Cards from before they were questions, which the server drops on sight.
    if (title.endsWith(' finished')) continue;
    if (pending.some((r) => (card.requestId && r.id === card.requestId) || (tab && (r.chat!.anchor.orchestratorId === tab || r.sessions.some((s) => s.orchestratorId === tab))))) continue;
    // The last sentence that asks; the card's own title when none does.
    const asked = summary.match(/[^.!?\n]*\?/g)?.map((q) => q.replace(/^[\s>*#-]+/, '').trim()).filter((q) => q.length > 5).pop();
    const at = Number(row.at) || now;
    const r: RequestRecord = {
      id: `req_${createHash('sha256').update(`${exportId}\0question\0${text(row.id)}`).digest('hex').slice(0, 12)}`,
      workspaceId, text: (asked ?? title).slice(0, 300), prompt: null, status: 'review', sessions: [], prs: [], createdAt: at, updatedAt: now,
      chat: { kind: 'decision', question: (asked ?? title).slice(0, 300), refs: tab ? [{ kind: 'session', label: title.replace(/ is asking you$/, ''), id: tab }] : [], anchor: { paneId: `agent:${workspaceId}`, at, messageId: null, orchestratorId: tab }, choices: [], context: summary, chosen: null },
    };
    db.prepare(`INSERT INTO requests (id, workspace_id, updated_at, json) VALUES (?, ?, ?, ?)`).run(r.id, workspaceId, now, JSON.stringify(r));
  }
}

/** What a row says on its new machine, whatever the manifest claims: the owning Workspace, and nothing that acts by itself. */
function settle(table: MigrationTable, row: Row, workspaceId: string): Row {
  if ('workspace_id' in row) row.workspace_id = workspaceId;
  if ('namespace_id' in row) row.namespace_id = workspaceId;
  if (table === 'closed_sessions') {
    row = editJson({ ...row, reopened_at: null, reopened_as: null }, (d) => Object.assign(d, { workspaceId, agentSessionId: null }));
  } else if (table === 'reminders') {
    // Paused until the user turns it on: the source may still be running the same one.
    row = editJson({ ...row, next_at: null }, (d) => Object.assign(d, { workspaceId, enabled: false, nextAt: null }));
  } else if (table === 'requests' || table === 'plans' || table === 'artifacts' || table === 'meetings') {
    row = editJson(row, (d) => Object.assign(d, { workspaceId }));
  }
  return row;
}

function writeMemory(rows: Row[], workspaceId: string): { inserted: number; kept: number } {
  const local = new Map<number, number>();
  let kept = 0;
  const same = db.prepare(`SELECT id FROM memory_meta WHERE workspace_id = ? AND kind = ? AND fp = ? AND status != 'merged' ORDER BY ts DESC LIMIT 1`);
  const existing = (r: Row) => {
    const fp = fingerprint(String(r.text).slice(0, 8000));
    return r.status !== 'merged' && fp ? (same.get(workspaceId, String(r.kind), fp) as { id: number } | undefined) : undefined;
  };
  // What the user deleted in this Workspace here stays deleted, with everything that was folded into it. Counted as kept:
  // the row was dealt with, and verify.ts accounts for every one.
  const forgotten = new Set(rows.filter((r) => !existing(r) && isForgotten(workspaceId, String(r.kind), String(r.text).slice(0, 8000))).map((r) => Number(r.local)));
  for (let size = -1; size !== forgotten.size; ) {
    size = forgotten.size;
    for (const r of rows) if (r.status === 'merged' && r.merged_into !== null && forgotten.has(Number(r.merged_into))) forgotten.add(Number(r.local));
  }
  for (const r of rows) {
    if (forgotten.has(Number(r.local))) {
      kept++;
      continue;
    }
    const text = String(r.text).slice(0, 8000);
    const fp = fingerprint(text);
    const hit = existing(r);
    if (hit) {
      local.set(Number(r.local), Number(hit.id));
      kept++;
      continue;
    }
    const id = insertText(text, String(r.kind), String(r.ref), workspaceId, Number(r.ts));
    local.set(Number(r.local), id);
    // The original time, importance and use: `remember` would stamp now and supersede by wording.
    db.prepare(`INSERT INTO memory_meta (id, workspace_id, kind, ref, ts, importance, fp, vec, vec_model, hits, last_hit, status) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`).run(
      id, workspaceId, String(r.kind), String(r.ref), Number(r.ts), Math.max(0, Math.min(1, Number(r.importance))), fp, toBlob(hashEmbed(text)), HASH_MODEL,
      Number(r.hits ?? 0), r.last_hit === null ? null : Number(r.last_hit), ['active', 'stale', 'merged'].includes(String(r.status)) ? String(r.status) : 'active');
  }
  for (const r of rows) {
    const id = local.get(Number(r.local));
    const into = r.merged_into === null ? undefined : local.get(Number(r.merged_into));
    if (r.status === 'merged' && id !== undefined && into !== undefined && id !== into) db.prepare(`UPDATE memory_meta SET merged_into = ? WHERE id = ?`).run(into, id);
  }
  return { inserted: rows.length - kept, kept };
}
