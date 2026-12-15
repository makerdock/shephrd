import { db } from './db.ts';

/**
 * PRs Shephrd has read as merged (`onPrMerged`, workspace-agent/attention.ts), kept across restarts: a Session closed by
 * hand or by the Workspace agent records no PR states, so the Session tracker asks here whether its PR was merged.
 * Merged is final on GitHub, so a row is never removed.
 */
db.exec(`CREATE TABLE IF NOT EXISTS merged_prs (url TEXT PRIMARY KEY, merged_at INTEGER NOT NULL)`);

const put = db.prepare(`INSERT OR IGNORE INTO merged_prs (url, merged_at) VALUES (?, ?)`);
const has = db.prepare(`SELECT 1 FROM merged_prs WHERE url = ?`);

export function recordMergedPr(url: string, mergedAt: number): void {
  put.run(url, mergedAt);
}

export const wasMerged = (url: string): boolean => !!has.get(url);
