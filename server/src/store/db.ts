import fs from 'node:fs';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { config } from '../config.ts';

/**
 * The one SQLite database, `<dataDir>/shephrd.db` (node:sqlite, WAL). It holds only what Shephrd itself owns:
 * Group chat posts (`feed/store.ts`), reported Project plans, meetings and alignment interviews (`store/*.ts`).
 * Transcripts are never copied in; they are read from Claude Code's JSONL and OpenCode's own database.
 */

fs.mkdirSync(config.dataDir, { recursive: true });
export const db = new DatabaseSync(path.join(config.dataDir, 'shephrd.db'));
// Wait for a lock instead of failing at once: `node --test` runs test files as parallel processes on one database.
db.exec(`PRAGMA busy_timeout = 5000;`);
db.exec(`PRAGMA journal_mode = WAL;`);

/** Stores keep whole objects as JSON next to the columns they are looked up by. */
export function parseJson<T>(text: string): T {
  return JSON.parse(text) as T;
}
