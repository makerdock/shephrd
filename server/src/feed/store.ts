import type { FeedPost } from '@shephrd/shared';
import { db } from '../store/db.ts';

/**
 * Persists Group chat (#fleet-updates) posts per Workspace in `~/.shephrd/shephrd.db`.
 * The `namespace_id` column predates Workspaces and now holds the herdr workspace id. Rows written
 * before that (base64url repo keys) are left in place and simply never match a Workspace again.
 */

db.exec(`
  CREATE TABLE IF NOT EXISTS feed (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    namespace_id TEXT NOT NULL,
    kind TEXT NOT NULL,
    pane_id TEXT,
    author TEXT NOT NULL,
    role TEXT NOT NULL,
    text TEXT NOT NULL,
    detail TEXT,
    ts INTEGER NOT NULL
  );
  CREATE INDEX IF NOT EXISTS feed_ns_ts ON feed (namespace_id, id);
`);
// Updates name their Orchestrator (tab id). Added after the table shipped, so older databases get the column here.
const columns = db.prepare(`PRAGMA table_info(feed)`).all() as unknown as { name: string }[];
if (!columns.some((c) => c.name === 'orchestrator_id')) db.exec(`ALTER TABLE feed ADD COLUMN orchestrator_id TEXT`);
// The PA's announcements say whether their turn was prompted (#11); older databases get the column here too.
if (!columns.some((c) => c.name === 'origin')) db.exec(`ALTER TABLE feed ADD COLUMN origin TEXT`);

const insertStmt = db.prepare(
  `INSERT INTO feed (namespace_id, kind, pane_id, orchestrator_id, author, role, text, detail, origin, ts)
   VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
);
const listStmt = db.prepare(
  `SELECT * FROM feed WHERE namespace_id = ? AND id < ? ORDER BY id DESC LIMIT ?`,
);

interface Row {
  id: number;
  namespace_id: string;
  kind: FeedPost['kind'];
  pane_id: string | null;
  orchestrator_id: string | null;
  author: string;
  role: FeedPost['role'];
  text: string;
  detail: string | null;
  origin: FeedPost['origin'] | null;
  ts: number;
}

const fromRow = (r: Row): FeedPost => ({
  id: r.id,
  workspaceId: r.namespace_id,
  kind: r.kind,
  paneId: r.pane_id,
  orchestratorId: r.orchestrator_id,
  author: r.author,
  role: r.role,
  text: r.text,
  detail: r.detail,
  ...(r.origin ? { origin: r.origin } : {}),
  ts: r.ts,
});

export function addPost(post: Omit<FeedPost, 'id' | 'ts'> & { ts?: number }): FeedPost {
  const ts = post.ts ?? Date.now();
  const orchestratorId = post.orchestratorId ?? null;
  const res = insertStmt.run(post.workspaceId, post.kind, post.paneId, orchestratorId, post.author, post.role, post.text, post.detail, post.origin ?? null, ts);
  return { ...post, orchestratorId, id: Number(res.lastInsertRowid), ts };
}

/** Newest-last page of posts older than `before`. */
export function listPosts(workspaceId: string, before = Number.MAX_SAFE_INTEGER, limit = 200): FeedPost[] {
  const rows = listStmt.all(workspaceId, before, limit) as unknown as Row[];
  return rows.map(fromRow).reverse();
}
