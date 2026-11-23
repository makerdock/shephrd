import fs from 'node:fs';
import path from 'node:path';
import { DatabaseSync, type StatementSync } from 'node:sqlite';
import { config } from '../config.ts';
import { redactStored } from '../redact.ts';

/**
 * The one SQLite database, `<dataDir>/shephrd.db` (node:sqlite, WAL). It holds only what Shephrd itself owns:
 * Group chat posts (`feed/store.ts`), reported Project plans, meetings and alignment interviews (`store/*.ts`).
 * Transcripts are never copied in; they are read from Claude Code's JSONL and OpenCode's own database.
 *
 * Nothing secret is ever written: every string bound to a statement's `run` goes through `redactStored` (redact.ts)
 * first, JSON documents value by value. That is the ingestion half of secret redaction for every store at once.
 */

fs.mkdirSync(config.dataDir, { recursive: true });
export const db = new DatabaseSync(path.join(config.dataDir, 'shephrd.db'));
// Wait for a lock instead of failing at once: `node --test` runs test files as parallel processes on one database.
db.exec(`PRAGMA busy_timeout = 5000;`);
db.exec(`PRAGMA journal_mode = WAL;`);

type Bound = Parameters<StatementSync['run']>[number];
const clean = (v: Bound): Bound => {
  if (typeof v === 'string') return redactStored(v);
  if (v && typeof v === 'object' && !ArrayBuffer.isView(v)) {
    return Object.fromEntries(Object.entries(v).map(([k, x]) => [k, typeof x === 'string' ? redactStored(x) : x])) as Bound;
  }
  return v;
};
const prepare = db.prepare.bind(db);
db.prepare = (sql: string, ...rest: unknown[]) => {
  const stmt = (prepare as (sql: string, ...rest: unknown[]) => StatementSync)(sql, ...rest);
  const run = stmt.run.bind(stmt) as (...params: Bound[]) => ReturnType<StatementSync['run']>;
  stmt.run = ((...params: Bound[]) => run(...params.map(clean))) as StatementSync['run'];
  return stmt;
};

/** Stores keep whole objects as JSON next to the columns they are looked up by. */
export function parseJson<T>(text: string): T {
  return JSON.parse(text) as T;
}
