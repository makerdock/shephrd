import { randomUUID } from 'node:crypto';
import { db } from '../store/db.ts';

/**
 * The Workspace agent's eve file memory, kept in Shephrd's own database so it follows the server, not the machine eve
 * runs on: one short document per eve scope key, versioned for compare-and-set (eve's `MemoryDocumentBackend`
 * contract, eve-agent/agent/lib/server-memory.ts).
 *
 * The key is eve's own: `memory.scope.key`, an opaque digest (`memscope1_` + base64url SHA-256) of the memory slot's
 * namespace and the session's authenticated principal. That is all a backend is handed (eve 1.9.0, `fileMemory`), so
 * the row is keyed by it and nothing here parses a Workspace out of it. Two principals (two Workspaces, or a principal
 * with no Workspace) never share a digest, so nothing reads across them.
 */
db.exec(`
  CREATE TABLE IF NOT EXISTS eve_scope_memory (
    scope_key TEXT PRIMARY KEY,
    content TEXT NOT NULL,
    version TEXT NOT NULL,
    updated_at INTEGER NOT NULL
  );
`);

/** eve's own cap on a memory document is 65,536 UTF-8 bytes, so anything eve accepts fits. */
export const MAX_MEMORY_CHARS = 65_536;
/** Exactly what eve's `createMemoryScope` produces: the prefix and a 32-byte digest in unpadded base64url. */
export const SCOPE_KEY = /^memscope1_[A-Za-z0-9_-]{43}$/;

export interface MemoryDoc {
  content: string;
  version: string;
}

export class MemoryConflict extends Error {}

const select = db.prepare(`SELECT content, version FROM eve_scope_memory WHERE scope_key = ?`);
const insert = db.prepare(`INSERT INTO eve_scope_memory (scope_key, content, version, updated_at) VALUES (?, ?, ?, ?) ON CONFLICT (scope_key) DO NOTHING`);
const update = db.prepare(`UPDATE eve_scope_memory SET content = ?, version = ?, updated_at = ? WHERE scope_key = ? AND version = ?`);

export function readMemory(key: string): MemoryDoc | null {
  const row = select.get(key) as MemoryDoc | undefined;
  return row ? { content: row.content, version: row.version } : null;
}

/**
 * Create (`expectedVersion` null) or replace on the version read; any other state throws `MemoryConflict`. Only a
 * row that is already there (create) or a version that no longer matches (replace) is a conflict: any other database
 * failure (busy, full disk) is thrown as it is, so the route answers 500 and not a misleading 409.
 */
export function writeMemory(key: string, content: string, expectedVersion: string | null): MemoryDoc {
  const version = randomUUID();
  const now = Date.now();
  if (expectedVersion === null) {
    if (Number(insert.run(key, content, version, now).changes) === 0) throw new MemoryConflict('the document already exists');
  } else if (Number(update.run(content, version, now, key, expectedVersion).changes) === 0) {
    throw new MemoryConflict('the document changed or is gone');
  }
  return { content, version };
}
