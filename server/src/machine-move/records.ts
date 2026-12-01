import { randomBytes } from 'node:crypto';
import type { MigrationExclusion, MigrationImportResult, MigrationManifest, MigrationRecords, MigrationTable } from '@shephrd/shared';
import { fingerprint, HASH_MODEL, hashEmbed, toBlob } from '../memory/embed.ts';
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

function placesOut(places: Places): (s: string) => string {
  const known = (['root', 'worktrees', 'home'] as const).filter((k) => places[k]).sort((a, b) => places[b]!.length - places[a]!.length);
  const rules = known.map((k) => [new RegExp(`${escapeRe(places[k]!)}(?![\\w.-])`, 'g'), `{{shephrd:${k}}}`] as const);
  return (s) => rules.reduce((t, [re, to]) => t.replace(re, () => to), s);
}
const placesIn = (places: Places) => (s: string) => s.replace(PLACE, (_m, k: keyof Places) => places[k] ?? places.home);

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
}

export function importRecords(input: unknown, hash: string, target: ImportTarget, now = Date.now()): MigrationImportResult {
  const m = readManifest(input);
  db.exec('BEGIN IMMEDIATE');
  try {
    const prior = db.prepare(`SELECT workspace_id, manifest, result FROM migration_imports WHERE export_id = ?`).get(m.exportId) as { workspace_id: string; manifest: string; result: string } | undefined;
    if (prior) {
      if (prior.manifest !== hash || prior.workspace_id !== target.workspaceId) throw new Error('This export was already imported with different contents.');
      db.exec('COMMIT');
      return { ...(JSON.parse(prior.result) as MigrationImportResult), replayed: true };
    }
    const result = write(m, target);
    // After every row: a file write can't be rolled back, and a retry after a failed commit finds the override already there.
    if (m.playbookOverride) result.playbookKept = !target.addPlaybook(m.playbookOverride);
    db.prepare(`INSERT INTO migration_imports (export_id, workspace_id, source, manifest, result, at) VALUES (?, ?, ?, ?, ?, ?)`).run(m.exportId, target.workspaceId, m.source.serverId, hash, JSON.stringify(result), now);
    db.exec('COMMIT');
    return result;
  } catch (err) {
    db.exec('ROLLBACK');
    throw err;
  }
}

function write(m: MigrationManifest, target: ImportTarget): MigrationImportResult {
  const ids = Object.values(m.ids).flat();
  const map = idLookup(m.exportId, m.workspace.id, target.workspaceId, ids);
  const back = placesIn(target.places);
  const move = <T>(v: T): T => deepText(mapDeep(v, map), back);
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
      const row = settle(table, throughRow(raw, move), target.workspaceId);
      insert.run(...cols.map((c) => (row[c] ?? null) as string | number | null));
    }
    result.inserted[table] = rows.length;
  }
  return result;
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
  for (const r of rows) {
    const text = String(r.text).slice(0, 8000);
    const fp = fingerprint(text);
    const hit = r.status !== 'merged' && fp ? (same.get(workspaceId, String(r.kind), fp) as { id: number } | undefined) : undefined;
    if (hit) {
      local.set(Number(r.local), Number(hit.id));
      kept++;
      continue;
    }
    const out = db.prepare(`INSERT INTO memory (text, kind, ref, workspace_id, ts) VALUES (?, ?, ?, ?, ?)`).run(text, String(r.kind), String(r.ref), workspaceId, Number(r.ts));
    const id = Number(out.lastInsertRowid);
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
