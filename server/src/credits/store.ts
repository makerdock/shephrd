import type { CreditPoint } from '@shephrd/shared';
import { db } from '../store/db.ts';
import type { CreditStore } from './types.ts';

/** One sample per provider per 5 minutes, however many clients poll; kept 8 days. */
export const BUCKET_MS = 5 * 60_000;
export const KEEP_MS = 8 * 86_400_000;

db.exec(`
  CREATE TABLE IF NOT EXISTS credit_samples (
    provider TEXT NOT NULL,
    bucket INTEGER NOT NULL,
    t INTEGER NOT NULL,
    used REAL,
    balance REAL,
    PRIMARY KEY (provider, bucket)
  );
`);

const put = db.prepare(`INSERT OR REPLACE INTO credit_samples (provider, bucket, t, used, balance) VALUES (?, ?, ?, ?, ?)`);
const prune = db.prepare(`DELETE FROM credit_samples WHERE t < ?`);
const since = db.prepare(`SELECT t, used, balance FROM credit_samples WHERE provider = ? AND t >= ? ORDER BY t`);

/** At most `max` points, evenly thinned, the newest kept. */
export function downsample<T>(rows: T[], max: number): T[] {
  if (rows.length <= max) return rows;
  const step = rows.length / max;
  const out: T[] = [];
  for (let i = 0; i < max; i++) out.push(rows[Math.min(rows.length - 1, Math.floor(rows.length - 1 - (max - 1 - i) * step))]!);
  return out;
}

export class SqliteCreditStore implements CreditStore {
  record(provider: string, t: number, used: number | null, balance: number | null): void {
    put.run(provider, Math.floor(t / BUCKET_MS), t, used, balance);
    prune.run(t - KEEP_MS);
  }
  history(provider: string, from: number, max: number): CreditPoint[] {
    return downsample(since.all(provider, from) as unknown as CreditPoint[], max).map((r) => ({ t: r.t, used: r.used, balance: r.balance }));
  }
}
