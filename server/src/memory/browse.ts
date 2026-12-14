import type { MemoryDeleteResult, MemoryEntry, MemoryKind, MemoryPage } from '@shephrd/shared';
import { redact } from '../redact.ts';
import { db } from '../store/db.ts';
import { dropVectors, tx, withSchemaRetry, wordingHash } from './memory.ts';

/**
 * What Settings → Memory shows and deletes.
 *
 * A delete forgets for good, in one transaction: the row, every row folded into it (`merged_into`, all the way down: a
 * digest's reports, a superseded preference) and any row with the same wording lose their text, their FTS terms and their
 * vectors, and each leaves a `memory_forgotten` tombstone (no text) so nothing inserts it again by itself (memory.ts).
 *
 * The chat, card, request or PR a memory came from is not touched: only what Shephrd learned from it goes.
 */

export const PAGE_MAX = 200;

/** The memory was folded into a newer one, so it is no longer listed; that one is what to delete. */
export class MergedMemoryError extends Error {}

export interface MemoryListQuery {
  /** Undefined: every Workspace. '' : global memories only. */
  workspaceId?: string;
  kind?: MemoryKind;
  /** Words that must all be in the text (any part of it, ignoring case for A–Z: SQLite's LIKE). */
  q?: string;
  limit?: number;
  /** The previous page's `nextBefore`. */
  before?: string;
  /** Also the old, never used ones (`status` stale): recall still finds them. */
  stale?: boolean;
}

/** `<ts>.<id>` of the last row of a page: the id breaks ties, so rows written in one millisecond are neither skipped nor repeated. */
export function readCursor(before: string): { ts: number; id: number } | null {
  const m = /^(\d{1,15})\.(\d{1,15})$/.exec(before);
  return m ? { ts: Number(m[1]), id: Number(m[2]) } : null;
}

interface ListRow {
  id: number;
  kind: MemoryKind;
  ref: string;
  workspace_id: string;
  ts: number;
  status: string;
  text: string;
}

/** A row and everything folded into it, however deep. `UNION` drops repeats, so a loop in the data ends. */
const FAMILY = `WITH RECURSIVE family(id) AS (SELECT ? UNION SELECT x.id FROM memory_meta x JOIN family f ON x.merged_into = f.id)`;

export function listMemories(o: MemoryListQuery = {}): MemoryPage {
  return withSchemaRetry(() => listOnce(o));
}

function listOnce(o: MemoryListQuery): MemoryPage {
  const limit = Math.max(1, Math.min(PAGE_MAX, Math.floor(o.limit ?? 50) || 50));
  const where = [o.stale ? `x.status IN ('active', 'stale')` : `x.status = 'active'`];
  const args: (string | number)[] = [];
  if (o.workspaceId !== undefined) {
    where.push('x.workspace_id = ?');
    args.push(o.workspaceId);
  }
  if (o.kind) {
    where.push('x.kind = ?');
    args.push(o.kind);
  }
  for (const word of (o.q ?? '').trim().split(/\s+/).filter(Boolean).slice(0, 12)) {
    where.push(`m.text LIKE ? ESCAPE '\\'`);
    args.push(`%${word.replace(/[\\%_]/g, '\\$&')}%`);
  }
  const from = `FROM memory_meta x JOIN memory m ON m.rowid = x.id WHERE ${where.join(' AND ')}`;
  const total = Number((db.prepare(`SELECT count(*) AS n ${from}`).get(...args) as { n: number }).n);

  const cursor = o.before ? readCursor(o.before) : null;
  const rows = db
    .prepare(`SELECT x.id, x.kind, x.ref, x.workspace_id, x.ts, x.status, m.text ${from} ${cursor ? 'AND (x.ts < ? OR (x.ts = ? AND x.id < ?))' : ''} ORDER BY x.ts DESC, x.id DESC LIMIT ?`)
    .all(...args, ...(cursor ? [cursor.ts, cursor.ts, cursor.id] : []), limit + 1) as unknown as ListRow[];
  const page = rows.slice(0, limit);
  const folded = db.prepare(`${FAMILY} SELECT count(*) - 1 AS n FROM family`);
  const entries = page.map(
    (r): MemoryEntry => ({
      id: Number(r.id),
      kind: r.kind,
      workspaceId: r.workspace_id,
      ref: redact(r.ref),
      text: redact(r.text),
      ts: Number(r.ts),
      stale: r.status === 'stale',
      folded: Number((folded.get(r.id) as { n: number }).n),
    }),
  );
  const last = page.at(-1);
  return { entries, nextBefore: rows.length > limit && last ? `${Number(last.ts)}.${Number(last.id)}` : null, total };
}

/** Forget one memory for good. Null when there is none with this id (deleted already, say). */
export function deleteMemory(id: number, now = Date.now()): MemoryDeleteResult | null {
  // Off by default: SQLite only unlinks a deleted row, and its text stays readable in the database file.
  db.exec('PRAGMA secure_delete = ON');
  try {
    return withSchemaRetry(() => tx(() => deleteOnce(id, now)));
  } finally {
    db.exec('PRAGMA secure_delete = OFF');
  }
}

function deleteOnce(id: number, now: number): MemoryDeleteResult | null {
  type Row = { id: number; workspace_id: string; kind: string; fp: string; status: string; text: string };
  const COLS = `x.id, x.workspace_id, x.kind, x.fp, x.status, m.text FROM memory_meta x JOIN memory m ON m.rowid = x.id`;
  const row = db.prepare(`SELECT ${COLS} WHERE x.id = ?`).get(id) as unknown as Row | undefined;
  if (!row) return null;
  // Deleting it alone would leave its words in the memory it was folded into (a digest quotes its reports).
  if (row.status === 'merged') throw new MergedMemoryError('This memory was merged into a newer one. Refresh the list and delete that one.');

  // The same words may be stored twice: rows from before deduping, or an older copy folded into something else.
  const hash = wordingHash(row.text);
  const twins = (db.prepare(`SELECT ${COLS} WHERE x.workspace_id = ? AND x.kind = ? AND x.fp = ?`).all(row.workspace_id, row.kind, row.fp) as unknown as Row[]).filter((t) => wordingHash(t.text).equals(hash));
  const ids = new Set<number>();
  for (const t of twins) for (const f of db.prepare(`${FAMILY} SELECT id FROM family`).all(t.id) as { id: number }[]) ids.add(Number(f.id));

  // The highest id per wording is kept: `insertText` numbers new rows above every tombstone.
  const bury = db.prepare(`INSERT INTO memory_forgotten (workspace_id, kind, hash, id, at) VALUES (?, ?, ?, ?, ?)
    ON CONFLICT (workspace_id, kind, hash) DO UPDATE SET id = MAX(id, excluded.id), at = excluded.at`);
  for (const gone of ids) {
    const g = db.prepare(`SELECT ${COLS} WHERE x.id = ?`).get(gone) as unknown as Row | undefined;
    if (g) bury.run(g.workspace_id, g.kind, wordingHash(g.text), gone, now);
    db.prepare(`DELETE FROM memory WHERE rowid = ?`).run(gone);
    db.prepare(`DELETE FROM memory_meta WHERE id = ?`).run(gone);
  }
  // FTS5 only marks a deleted row's terms: they stay in the index until its segments merge. Merge them now.
  db.exec(`INSERT INTO memory (memory) VALUES ('optimize')`);
  dropVectors([...ids]);
  return { removed: [...ids].sort((a, b) => a - b) };
}
