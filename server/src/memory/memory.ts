import { createHash } from 'node:crypto';
import type { MemoryHit, MemoryKind } from '@shephrd/shared';
import { redact } from '../redact.ts';
import { db } from '../store/db.ts';
import { cosine, fingerprint, fromBlob, HASH_MODEL, hashEmbed, toBlob, words } from './embed.ts';
import { ollamaConfig, ollamaEmbed, ollamaModelId } from './ollama.ts';

/**
 * Shephrd's long-term memory: local, in `shephrd.db`, never sent anywhere.
 *
 * - `memory` (FTS5, porter stemming) holds the text, as before: BM25 keyword search, and `memoriesOf`'s exact filters.
 * - `memory_meta` (one row per memory rowid) holds what ranking and upkeep need: the hash vector (embed.ts), an optional
 *   Ollama vector, importance, a wording fingerprint, hit counts and a status (`active`; `stale` = old and never used,
 *   still searchable at a discount; `merged` = folded into `merged_into`, never returned).
 *
 * `remember` dedupes on the way in (same wording → the old row is refreshed), and a new preference / decision / fact
 * supersedes a near-identical older one. `recall` is hybrid: BM25 and vector candidates are fused into a relevance
 * score, then weighted by recency (a half-life per kind: a preference lasts a year, a report fades in ten days) and
 * importance. Consolidation (consolidate.ts) merges duplicates and digests old reports; distil.ts writes the durable
 * memories.
 *
 * `workspaceId` '' is a global memory (a global playbook rule): recall in any Workspace sees it.
 *
 * - `memory_forgotten` holds what the user deleted (browse.ts): Workspace, kind, a SHA-256 of the wording, the row's id
 *   and when. Never text. Every path that inserts a memory asks `isForgotten` first (`remember`, `backfill`, the
 *   machine-move import), so a deleted memory doesn't come back by itself; only the user saying it again (`said`) does.
 */

db.exec(`
  CREATE VIRTUAL TABLE IF NOT EXISTS memory USING fts5(
    text, kind UNINDEXED, ref UNINDEXED, workspace_id UNINDEXED, ts UNINDEXED,
    tokenize = 'porter unicode61'
  );
  CREATE TABLE IF NOT EXISTS memory_meta (
    id INTEGER PRIMARY KEY,
    workspace_id TEXT NOT NULL,
    kind TEXT NOT NULL,
    ref TEXT NOT NULL,
    ts INTEGER NOT NULL,
    importance REAL NOT NULL,
    fp TEXT NOT NULL,
    vec BLOB,
    vec_model TEXT,
    sem_vec BLOB,
    sem_model TEXT,
    hits INTEGER NOT NULL DEFAULT 0,
    last_hit INTEGER,
    status TEXT NOT NULL DEFAULT 'active',
    merged_into INTEGER
  );
  CREATE INDEX IF NOT EXISTS memory_meta_ws ON memory_meta (workspace_id, status, ts);
  CREATE INDEX IF NOT EXISTS memory_meta_fp ON memory_meta (workspace_id, kind, fp);
  CREATE INDEX IF NOT EXISTS memory_meta_into ON memory_meta (merged_into) WHERE merged_into IS NOT NULL;
  CREATE TABLE IF NOT EXISTS memory_forgotten (
    workspace_id TEXT NOT NULL,
    kind TEXT NOT NULL,
    hash BLOB NOT NULL,
    id INTEGER NOT NULL,
    at INTEGER NOT NULL,
    PRIMARY KEY (workspace_id, kind, hash)
  ) WITHOUT ROWID;
`);

export const GLOBAL = '';

/** Durable kinds: distilled from events, slow to fade, and a newer near-identical one supersedes the older. */
export const DURABLE: ReadonlySet<MemoryKind> = new Set(['preference', 'decision', 'fact', 'outcome']);

/** How much a memory matters on its own (0–1), unless the writer says otherwise. */
export const IMPORTANCE: Record<MemoryKind, number> = {
  preference: 0.85,
  decision: 0.8,
  fact: 0.7,
  outcome: 0.65,
  pr: 0.6,
  request: 0.55,
  plan: 0.55,
  note: 0.4,
  reply: 0.4,
  report: 0.35,
};

/** Recency half-life in days: after it, a memory's recency weight is halfway to its floor. */
export const HALF_LIFE_DAYS: Record<MemoryKind, number> = {
  preference: 365,
  decision: 180,
  fact: 180,
  outcome: 90,
  pr: 60,
  request: 60,
  plan: 45,
  note: 21,
  reply: 14,
  report: 10,
};

/** Cosine above which a new durable memory supersedes an older one of the same kind. */
export const SUPERSEDE_COSINE = 0.82;

export interface MemoryInput {
  kind: MemoryKind;
  ref: string;
  workspaceId: string;
  text: string;
  ts?: number;
  /** 0–1; defaults to `IMPORTANCE[kind]`. */
  importance?: number;
  /** The user said this just now (a message, a picked decision, a playbook rule): learned even if they once deleted it. */
  said?: boolean;
}

interface MetaRow {
  id: number;
  workspace_id: string;
  kind: MemoryKind;
  ref: string;
  ts: number;
  importance: number;
  vec: Uint8Array | null;
  sem_vec: Uint8Array | null;
  sem_model: string | null;
  hits: number;
  status: 'active' | 'stale' | 'merged';
}

const clamp01 = (x: number) => Math.max(0, Math.min(1, x));

/**
 * Retry `fn` when another process changed the schema under it (SQLITE_SCHEMA, 17): FTS5's table constructor reports it
 * instead of re-preparing. Only happens with several processes on one database (the tests); bounded at 3 tries.
 */
export function withSchemaRetry<T>(fn: () => T): T {
  for (let i = 0; ; i++) {
    try {
      return fn();
    } catch (err) {
      if ((err as { errcode?: number }).errcode !== 17 || i >= 2) throw err;
    }
  }
}

/**
 * Run `fn` in one write transaction, so the FTS row and its meta row appear together. Another process on the same
 * database (the tests run files in parallel) never sees one without the other. Joins a transaction already open.
 */
export function tx<T>(fn: () => T): T {
  if (db.isTransaction) return fn();
  db.exec('BEGIN IMMEDIATE');
  try {
    const out = fn();
    db.exec('COMMIT');
    return out;
  } catch (err) {
    db.exec('ROLLBACK');
    throw err;
  }
}

/** Decoded hash vectors by memory id: a row's vector never changes once written (backfill clears the cache). */
const vecCache = new Map<number, Float32Array | null>();
function vecOf(id: number, blob: Uint8Array | null): Float32Array | null {
  let v = vecCache.get(id);
  if (v === undefined) {
    if (vecCache.size > 20_000) vecCache.clear();
    v = fromBlob(blob);
    vecCache.set(id, v);
  }
  return v;
}

/** Drop decoded vectors of rows that are gone. */
export function dropVectors(ids: number[]) {
  for (const id of ids) vecCache.delete(id);
}

// ---- Forgotten memories (tombstones) -----------------------------------------------------------------------------------

/**
 * SHA-256 of a memory's wording: every word and number in order, case and punctuation aside. Stricter than
 * `fingerprint`, which drops short words and stops at 400 characters: deleting "step 2 failed" must not block "step 3 failed".
 * Redacted first: a row from before redaction matches its redacted copy (a machine move's), and no hash is of a secret.
 */
export function wordingHash(text: string): Buffer {
  const clean = redact(text);
  const all = clean.toLowerCase().match(/[\p{L}\p{N}]+/gu);
  return createHash('sha256').update(all ? all.join(' ') : clean.trim()).digest();
}

/** The user deleted a memory of this kind and wording in this Workspace. */
export function isForgotten(workspaceId: string, kind: string, text: string): boolean {
  return !!db.prepare(`SELECT 1 FROM memory_forgotten WHERE workspace_id = ? AND kind = ? AND hash = ?`).get(workspaceId, kind, wordingHash(text));
}

/**
 * Insert a memory's text row and return its id, always above any id in use or deleted: SQLite would hand out a deleted
 * highest rowid again, and a Delete of a stale list entry would then hit another memory.
 */
export function insertText(text: string, kind: string, ref: string, workspaceId: string, ts: number): number {
  const top = db.prepare(`SELECT rowid AS id FROM memory ORDER BY rowid DESC LIMIT 1`).get() as { id: number } | undefined;
  const gone = db.prepare(`SELECT MAX(id) AS id FROM memory_forgotten`).get() as { id: number | null };
  const id = Math.max(Number(top?.id ?? 0), Number(gone.id ?? 0)) + 1;
  db.prepare(`INSERT INTO memory (rowid, text, kind, ref, workspace_id, ts) VALUES (?, ?, ?, ?, ?, ?)`).run(id, text, kind, ref, workspaceId, ts);
  return id;
}

/**
 * Store one memory (redacted, trimmed to 8000 chars). Returns its id, or null when there is nothing to store, or when
 * the user deleted this wording and isn't the one saying it again (`said`).
 * The same wording again (fingerprint, same kind and Workspace) refreshes the existing row's time and importance.
 */
export function remember(e: MemoryInput): number | null {
  const text = redact(e.text.trim().slice(0, 8000));
  if (!text) return null;
  const id = withSchemaRetry(() => tx(() => write(e, text)));
  if (id !== null && ollamaConfig()) embedPendingSoon();
  return id;
}

function write(e: MemoryInput, text: string): number | null {
  const ts = e.ts ?? Date.now();
  const importance = clamp01(e.importance ?? IMPORTANCE[e.kind] ?? 0.4);
  const fp = fingerprint(text);
  if (fp) {
    const same = db
      .prepare(`SELECT id, ts, importance FROM memory_meta WHERE workspace_id = ? AND kind = ? AND fp = ? AND status != 'merged' ORDER BY ts DESC LIMIT 1`)
      .get(e.workspaceId, e.kind, fp) as { id: number; ts: number; importance: number } | undefined;
    if (same) {
      const at = Math.max(Number(same.ts), ts);
      db.prepare(`UPDATE memory_meta SET ts = ?, importance = ?, status = 'active' WHERE id = ?`).run(at, Math.max(Number(same.importance), importance), same.id);
      // The FTS row's ts too: `memoriesOf` (the standups) reads it.
      db.prepare(`UPDATE memory SET ts = ? WHERE rowid = ?`).run(at, same.id);
      return Number(same.id);
    }
  }
  if (!e.said && isForgotten(e.workspaceId, e.kind, text)) return null;
  const id = insertText(text, e.kind, e.ref, e.workspaceId, ts);
  const vec = hashEmbed(text);
  db.prepare(`INSERT OR REPLACE INTO memory_meta (id, workspace_id, kind, ref, ts, importance, fp, vec, vec_model) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`).run(
    id,
    e.workspaceId,
    e.kind,
    e.ref,
    ts,
    importance,
    fp,
    toBlob(vec),
    HASH_MODEL,
  );
  if (DURABLE.has(e.kind)) supersede(id, e.workspaceId, e.kind, vec, ts);
  return id;
}

/** A newer durable memory replaces older near-identical ones of its kind ("use npm" → "use pnpm"): they fold into it. */
function supersede(id: number, workspaceId: string, kind: MemoryKind, vec: Float32Array, ts: number) {
  const rows = db
    .prepare(`SELECT id, ts, importance, vec FROM memory_meta WHERE workspace_id = ? AND kind = ? AND status != 'merged' AND id != ? ORDER BY ts DESC LIMIT 500`)
    .all(workspaceId, kind, id) as { id: number; ts: number; importance: number; vec: Uint8Array | null }[];
  let importance = 0;
  for (const r of rows) {
    if (Number(r.ts) > ts) continue;
    const v = fromBlob(r.vec);
    if (v && cosine(v, vec) >= SUPERSEDE_COSINE) {
      db.prepare(`UPDATE memory_meta SET status = 'merged', merged_into = ? WHERE id = ?`).run(id, r.id);
      importance = Math.max(importance, Number(r.importance));
    }
  }
  if (importance) db.prepare(`UPDATE memory_meta SET importance = MAX(importance, ?) WHERE id = ?`).run(importance, id);
}

/** Mark the active memories of `kind` whose wording matches `text` as stale (a playbook rule was removed, say). */
export function forget(workspaceId: string, kind: MemoryKind, text: string): number {
  const fp = fingerprint(redact(text));
  if (!fp) return 0;
  return Number(db.prepare(`UPDATE memory_meta SET status = 'stale', importance = MIN(importance, 0.2) WHERE workspace_id = ? AND kind = ? AND fp = ? AND status = 'active'`).run(workspaceId, kind, fp).changes);
}

/**
 * The memory entries of one kind about one ref (a Project's `report`s, say) in one Workspace since `since`, oldest
 * first. Exact column filters, no FTS match: the standups read a Project's own reports this way.
 */
export function memoriesOf(kind: MemoryKind, ref: string, workspaceId: string, since: number, limit = 20): { text: string; ts: number }[] {
  return withSchemaRetry(() => memoriesOfOnce(kind, ref, workspaceId, since, limit));
}

function memoriesOfOnce(kind: MemoryKind, ref: string, workspaceId: string, since: number, limit: number): { text: string; ts: number }[] {
  const rows = db
    .prepare(`SELECT text, ts FROM memory WHERE kind = ? AND ref = ? AND workspace_id = ? AND ts >= ? ORDER BY ts DESC LIMIT ?`)
    .all(kind, ref, workspaceId, since, limit) as { text: string; ts: number }[];
  return rows.map((r) => ({ text: r.text, ts: Number(r.ts) })).reverse();
}

// ---- Recall ------------------------------------------------------------------------------------------------------------

/** Turn free text into an FTS5 query: each content word a prefix term, OR-ed, so phrasing doesn't have to match. */
export function ftsQuery(q: string): string | null {
  const ws = [...new Set(words(q))].slice(0, 16);
  return ws.length ? ws.map((w) => `"${w.replace(/"/g, '')}"*`).join(' OR ') : null;
}

export interface RecallOptions {
  /** Refs to leave out (the request a brief is being written for). */
  exclude?: string[];
  /** Only these kinds. */
  kinds?: MemoryKind[];
  /**
   * Drop hits whose relevance (0–1, before recency and importance) is below this. Default 0.05: the recall tool returns
   * weak matches too (ranked last), as the old BM25 recall did; auto-injection (inject.ts) sets a far higher bar.
   */
  minRelevance?: number;
  /** Leave out `stale` memories (auto-injection does; the recall tool keeps them, ranked lower). */
  activeOnly?: boolean;
  /** Count the hits as used (hits, last_hit). Default true. */
  touch?: boolean;
  /** A query vector from the semantic embedder, with its model id (recallAsync sets it). */
  semantic?: { vec: Float32Array; model: string } | null;
  now?: number;
}

/** Recency weight: 1 today, halfway to the floor (0.55) after the kind's half-life. */
export function recencyWeight(kind: MemoryKind, days: number): number {
  return 0.55 + 0.45 * Math.pow(2, -Math.max(0, days) / (HALF_LIFE_DAYS[kind] ?? 30));
}

export const importanceWeight = (importance: number) => 0.7 + 0.6 * clamp01(importance);

/** How many recent memories of a Workspace the vector scan reads. A few thousand cosines take a few milliseconds. */
const VECTOR_SCAN = 5000;

/**
 * Local recall, hybrid: BM25 (keywords) and vectors (meaning) fused into one relevance, times recency and importance.
 * Scoped to one Workspace (plus global memories) unless `workspaceId` is null. Near-duplicate hits are dropped so the
 * list carries different facts.
 */
export function recall(query: string, workspaceId: string | null, limit = 8, opts: RecallOptions = {}): MemoryHit[] {
  return withSchemaRetry(() => recallOnce(query, workspaceId, limit, opts));
}

function recallOnce(query: string, workspaceId: string | null, limit: number, opts: RecallOptions): MemoryHit[] {
  const match = ftsQuery(query);
  if (!match || limit <= 0) return [];
  const now = opts.now ?? Date.now();
  const scope = workspaceId === null ? '' : `AND workspace_id IN (?, '')`;
  const scopeArgs = workspaceId === null ? [] : [workspaceId];

  // Keyword candidates.
  const bm = db
    .prepare(`SELECT rowid AS id, bm25(memory) AS rank FROM memory WHERE memory MATCH ? ${scope} ORDER BY rank LIMIT 80`)
    .all(match, ...scopeArgs) as { id: number; rank: number }[];
  const bmScore = new Map<number, number>();
  for (const r of bm) bmScore.set(Number(r.id), -Number(r.rank));
  const bmMax = Math.max(1e-9, ...bmScore.values());

  // Vector candidates.
  const qv = hashEmbed(query);
  // Small columns only; vectors come from the cache, read from SQLite just for the rows it lacks.
  const semCol = opts.semantic ? 'sem_vec' : 'NULL AS sem_vec';
  const metas = db
    .prepare(`SELECT id, workspace_id, kind, ref, ts, importance, NULL AS vec, ${semCol}, sem_model, hits, status FROM memory_meta WHERE status != 'merged' ${scope} ORDER BY ts DESC LIMIT ${VECTOR_SCAN}`)
    .all(...scopeArgs) as unknown as MetaRow[];
  const missing = metas.map((m) => Number(m.id)).filter((id) => !vecCache.has(id));
  for (let i = 0; i < missing.length; i += 500) {
    const chunk = missing.slice(i, i + 500);
    const rows = db.prepare(`SELECT id, vec FROM memory_meta WHERE id IN (${chunk.map(() => '?').join(',')})`).all(...chunk) as { id: number; vec: Uint8Array | null }[];
    for (const r of rows) vecOf(Number(r.id), r.vec);
  }
  const exclude = new Set(opts.exclude ?? []);
  const kinds = opts.kinds ? new Set(opts.kinds) : null;
  const minRel = opts.minRelevance ?? 0.05;

  const scored: { m: MetaRow; v: Float32Array | null; relevance: number; score: number }[] = [];
  for (const m of metas) {
    if (exclude.has(m.ref) || (kinds && !kinds.has(m.kind)) || (opts.activeOnly && m.status === 'stale')) continue;
    const v = vecOf(Number(m.id), m.vec);
    const hashCos = v ? cosine(qv, v) : 0;
    let cos = hashCos;
    if (opts.semantic && m.sem_model === opts.semantic.model) {
      const sv = fromBlob(m.sem_vec);
      // Semantic models rate unrelated text ~0.3–0.5: rescale so only real similarity counts.
      if (sv) cos = Math.max(hashCos, (cosine(opts.semantic.vec, sv) - 0.45) / 0.55);
    }
    const bmN = (bmScore.get(Number(m.id)) ?? 0) / bmMax;
    const vecN = clamp01((cos - 0.08) / 0.5);
    if (!bmN && vecN <= 0) continue;
    // Both signals agreeing beats either alone.
    const relevance = clamp01(0.45 * bmN + 0.55 * vecN + 0.15 * Math.min(bmN, vecN));
    if (relevance < minRel) continue;
    const days = (now - Number(m.ts)) / 86_400_000;
    const score = relevance * recencyWeight(m.kind, days) * importanceWeight(Number(m.importance)) * (m.status === 'stale' ? 0.6 : 1);
    scored.push({ m, v, relevance, score });
  }
  scored.sort((a, b) => b.score - a.score);

  // Diversity: skip a hit nearly identical to one already picked.
  const picked: typeof scored = [];
  for (const s of scored) {
    if (picked.length >= limit) break;
    if (s.v && picked.some((p) => p.v && cosine(p.v, s.v!) > 0.9)) continue;
    picked.push(s);
  }
  if (!picked.length) return [];

  const ids = picked.map((p) => Number(p.m.id));
  const texts = new Map(
    (db.prepare(`SELECT rowid AS id, text FROM memory WHERE rowid IN (${ids.map(() => '?').join(',')})`).all(...ids) as { id: number; text: string }[]).map((r) => [Number(r.id), r.text]),
  );
  if (opts.touch !== false) db.prepare(`UPDATE memory_meta SET hits = hits + 1, last_hit = ? WHERE id IN (${ids.map(() => '?').join(',')})`).run(now, ...ids);
  return picked.map((p) => ({
    kind: p.m.kind,
    ref: p.m.ref,
    workspaceId: p.m.workspace_id,
    text: (texts.get(Number(p.m.id)) ?? '').slice(0, 600),
    ts: Number(p.m.ts),
    score: Math.round(p.score * 1000) / 1000,
    importance: Math.round(Number(p.m.importance) * 100) / 100,
  }));
}

/** `recall`, with the Ollama query vector when semantic embeddings are on (falls back to `recall` as is). */
export async function recallAsync(query: string, workspaceId: string | null, limit = 8, opts: RecallOptions = {}): Promise<MemoryHit[]> {
  const c = ollamaConfig();
  if (c && words(query).length) {
    const out = await ollamaEmbed(c, [query], 3000);
    if (out?.[0]) return recall(query, workspaceId, limit, { ...opts, semantic: { vec: out[0], model: ollamaModelId(c) } });
  }
  return recall(query, workspaceId, limit, opts);
}

// ---- Upkeep: backfill and semantic vectors -------------------------------------------------------------------------

/**
 * Give every memory row a `memory_meta` row (rows written before this layer existed, or by an older hash model).
 * Idempotent; runs at import. Returns how many rows it filled. A row whose wording the user deleted is dropped, not indexed.
 */
export function backfill(): number {
  return withSchemaRetry(() => tx(backfillRows));
}

function backfillRows(): number {
  const missing = db
    .prepare(`SELECT m.rowid AS id, m.text, m.kind, m.ref, m.workspace_id, m.ts FROM memory m LEFT JOIN memory_meta x ON x.id = m.rowid WHERE x.id IS NULL OR x.vec_model IS NOT ? LIMIT 20000`)
    .all(HASH_MODEL) as { id: number; text: string; kind: MemoryKind; ref: string; workspace_id: string; ts: number }[];
  if (missing.length) vecCache.clear();
  for (const r of missing) {
    const exists = db.prepare(`SELECT 1 FROM memory_meta WHERE id = ?`).get(r.id);
    if (exists) {
      db.prepare(`UPDATE memory_meta SET vec = ?, vec_model = ? WHERE id = ?`).run(toBlob(hashEmbed(r.text)), HASH_MODEL, r.id);
      continue;
    }
    if (isForgotten(r.workspace_id, r.kind, r.text)) {
      db.prepare(`DELETE FROM memory WHERE rowid = ?`).run(r.id);
      continue;
    }
    db.prepare(`INSERT OR IGNORE INTO memory_meta (id, workspace_id, kind, ref, ts, importance, fp, vec, vec_model) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`).run(
      r.id,
      r.workspace_id,
      r.kind,
      r.ref,
      Number(r.ts),
      IMPORTANCE[r.kind] ?? 0.4,
      fingerprint(r.text),
      toBlob(hashEmbed(r.text)),
      HASH_MODEL,
    );
  }
  return missing.length;
}

backfill();

let pending: ReturnType<typeof setTimeout> | null = null;

function embedPendingSoon() {
  if (pending) return;
  pending = setTimeout(() => {
    pending = null;
    void embedPending();
  }, 2000);
  pending.unref?.();
}

/** Fill Ollama vectors for active memories that lack one for the configured model, 32 at a time. */
export async function embedPending(max = 512): Promise<number> {
  const c = ollamaConfig();
  if (!c) return 0;
  const model = ollamaModelId(c);
  let done = 0;
  while (done < max) {
    const rows = db
      .prepare(`SELECT x.id, m.text FROM memory_meta x JOIN memory m ON m.rowid = x.id WHERE x.status != 'merged' AND x.sem_model IS NOT ? ORDER BY x.ts DESC LIMIT 32`)
      .all(model) as { id: number; text: string }[];
    if (!rows.length) break;
    const vecs = await ollamaEmbed(c, rows.map((r) => r.text));
    if (!vecs) break;
    rows.forEach((r, i) => db.prepare(`UPDATE memory_meta SET sem_vec = ?, sem_model = ? WHERE id = ?`).run(toBlob(vecs[i]!), model, r.id));
    done += rows.length;
  }
  return done;
}
