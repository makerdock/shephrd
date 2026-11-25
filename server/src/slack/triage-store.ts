import { db, parseJson } from '../store/db.ts';
import type { TriageMark, TriageMarks } from './summary.ts';

/**
 * The Slack card's marks in SQLite (`slack_triage_marks`), so a dismissed item stays hidden and a worked one keeps its
 * request across restarts. One row per item id; the row holds the item's message refs (never message text). Marks
 * older than `KEEP_MS` are pruned: the card's window is never longer than a day, so they can't match anything.
 */

const KEEP_MS = 14 * 24 * 3_600_000;

db.exec(`
  CREATE TABLE IF NOT EXISTS slack_triage_marks (
    id TEXT PRIMARY KEY,
    updated_at INTEGER NOT NULL,
    json TEXT NOT NULL
  );
`);

export class SqliteTriageMarks implements TriageMarks {
  private cache: TriageMark[] | null = null;

  list(): TriageMark[] {
    if (!this.cache) {
      db.prepare(`DELETE FROM slack_triage_marks WHERE updated_at < ?`).run(Date.now() - KEEP_MS);
      const rows = db.prepare(`SELECT json FROM slack_triage_marks ORDER BY updated_at DESC`).all() as { json: string }[];
      this.cache = rows.map((r) => parseJson<TriageMark>(r.json));
    }
    return this.cache;
  }

  save(mark: TriageMark): void {
    db.prepare(`INSERT OR REPLACE INTO slack_triage_marks (id, updated_at, json) VALUES (?, ?, ?)`).run(mark.id, Date.now(), JSON.stringify(mark));
    this.cache = null;
  }
}
