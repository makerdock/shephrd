import fs from 'node:fs';
import path from 'node:path';
import type { DatabaseSync } from 'node:sqlite';
import { countSecrets, redactStored } from '../redact.ts';

/**
 * One-off purge of secrets Shephrd stored before redaction existed (redact.ts): every text column of every table in
 * `shephrd.db` (ledger, recall memory, feed, plans, health, archive…) and Shephrd's own append-only records under the
 * data dir (`*.jsonl`, `*.log`) are redacted in place. Results are counts only: a purge must never print what it found.
 *
 * `runPurgeOnce` runs it at server start, once per database (recorded in `shephrd_migrations`);
 * `scripts/purge-secrets.ts` runs it on demand and also reports which Claude Code transcripts hold secrets.
 */

export interface PurgeCounts {
  /** Per table: rows rewritten and secrets redacted. */
  tables: Record<string, { rows: number; secrets: number }>;
  /** Per data-dir file (relative path): lines rewritten and secrets redacted. */
  files: Record<string, { lines: number; secrets: number }>;
}

const MIGRATION = 'purge-secrets-v1';

/** Data-dir folders that are not Shephrd's records: git worktrees, app backups, images, LAN device keys. */
const SKIP_DIRS = new Set(['worktrees', 'app-backup', 'logos', 'lan']);

/** Redact every text value in every ordinary table. FTS5 tables are updated through the table, never their shadow tables. */
export function purgeDatabase(db: DatabaseSync): PurgeCounts['tables'] {
  const out: PurgeCounts['tables'] = {};
  const tables = db.prepare(`SELECT name, sql FROM sqlite_master WHERE type = 'table' AND name NOT LIKE 'sqlite_%'`).all() as { name: string; sql: string | null }[];
  const virtual = tables.filter((t) => /^CREATE VIRTUAL TABLE/i.test(t.sql ?? '')).map((t) => t.name);
  const shadow = (name: string) => virtual.some((v) => name.startsWith(`${v}_`));
  for (const t of tables) {
    if (shadow(t.name) || /WITHOUT ROWID/i.test(t.sql ?? '')) continue;
    const q = (s: string) => `"${s.replace(/"/g, '""')}"`;
    const cols = (db.prepare(`PRAGMA table_info(${q(t.name)})`).all() as { name: string }[]).map((c) => c.name);
    if (!cols.length) continue;
    const rows = db.prepare(`SELECT rowid AS __rowid, ${cols.map(q).join(', ')} FROM ${q(t.name)}`).all() as Record<string, unknown>[];
    let changedRows = 0;
    let secrets = 0;
    for (const row of rows) {
      const updates: [string, string][] = [];
      for (const c of cols) {
        const v = row[c];
        if (typeof v !== 'string') continue;
        const clean = redactStored(v);
        if (clean === v) continue;
        secrets += Math.max(1, countSecrets(v));
        updates.push([c, clean]);
      }
      if (!updates.length) continue;
      db.prepare(`UPDATE ${q(t.name)} SET ${updates.map(([c]) => `${q(c)} = ?`).join(', ')} WHERE rowid = ?`).run(...updates.map(([, v]) => v), row.__rowid as number);
      changedRows++;
    }
    if (changedRows) out[t.name] = { rows: changedRows, secrets };
  }
  return out;
}

/** Shephrd's own line records under the data dir (`*.jsonl`, `*.log`), redacted in place. */
export function purgeDataFiles(dataDir: string): PurgeCounts['files'] {
  const out: PurgeCounts['files'] = {};
  const walk = (dir: string) => {
    for (const ent of fs.readdirSync(dir, { withFileTypes: true })) {
      const full = path.join(dir, ent.name);
      if (ent.isDirectory()) {
        if (!(dir === dataDir && SKIP_DIRS.has(ent.name))) walk(full);
      } else if (ent.isFile() && /\.(jsonl|log)$/.test(ent.name)) {
        const text = fs.readFileSync(full, 'utf8');
        let lines = 0;
        let secrets = 0;
        const clean = text
          .split('\n')
          .map((line) => {
            const c = redactStored(line);
            if (c !== line) {
              lines++;
              secrets += Math.max(1, countSecrets(line));
            }
            return c;
          })
          .join('\n');
        // Rewritten in place (not renamed), so a process appending to the file keeps writing to it.
        if (lines) {
          fs.writeFileSync(full, clean);
          out[path.relative(dataDir, full)] = { lines, secrets };
        }
      }
    }
  };
  if (fs.existsSync(dataDir)) walk(dataDir);
  return out;
}

export function purgeSecrets(db: DatabaseSync, dataDir: string): PurgeCounts {
  return { tables: purgeDatabase(db), files: purgeDataFiles(dataDir) };
}

/** At server start: purge once per database. Returns the counts, or null when it already ran. */
export function runPurgeOnce(db: DatabaseSync, dataDir: string): PurgeCounts | null {
  db.exec(`CREATE TABLE IF NOT EXISTS shephrd_migrations (name TEXT PRIMARY KEY, at INTEGER NOT NULL)`);
  if (db.prepare(`SELECT 1 FROM shephrd_migrations WHERE name = ?`).get(MIGRATION)) return null;
  const counts = purgeSecrets(db, dataDir);
  db.prepare(`INSERT INTO shephrd_migrations (name, at) VALUES (?, ?)`).run(MIGRATION, Date.now());
  return counts;
}

/** "3 secrets in 2 rows of memory; …" — counts only. */
export function describePurge(c: PurgeCounts): string {
  const parts = [
    ...Object.entries(c.tables).map(([t, n]) => `${n.secrets} in ${n.rows} rows of ${t}`),
    ...Object.entries(c.files).map(([f, n]) => `${n.secrets} in ${n.lines} lines of ${f}`),
  ];
  return parts.length ? `redacted ${parts.join('; ')}` : 'nothing to redact';
}
