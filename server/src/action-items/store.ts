import { db, parseJson } from '../store/db.ts';
import type { ActionItem } from '@shephrd/shared';

/**
 * The Action items card's data in SQLite: the extracted items (`action_items`), which source texts were already read
 * (`action_item_seen`: a key and a time, no text) and the user's marks (`action_item_marks`: dismissed, worked on). The
 * transcripts and dictation the items came from are never stored. Old rows are pruned: items after `KEEP_MS`.
 */

export const KEEP_MS = 14 * 24 * 3_600_000;
const SEEN_KEEP_MS = 30 * 24 * 3_600_000;

export type StoredItem = Omit<ActionItem, 'work'>;

export interface ItemMark {
  id: string;
  dismissedAt: number | null;
  work: { workspaceId: string; requestId: string; at: number } | null;
}

export interface ActionItemStore {
  items(): StoredItem[];
  add(items: StoredItem[]): void;
  /** `items` become all there is under `prefix` (one note's ids); rows with a mark (dismissed, worked on) stay. */
  replace(prefix: string, items: StoredItem[]): void;
  /** Whether this source text was read before (`granola:<note>:<updated>`, `wispr:<entry>`). */
  seen(key: string): boolean;
  markSeen(key: string, at: number): void;
  /** The newest `at` among seen keys starting with `prefix`, or null. */
  lastSeen(prefix: string): number | null;
  mark(id: string): ItemMark | null;
  saveMark(mark: ItemMark): void;
}

db.exec(`
  CREATE TABLE IF NOT EXISTS action_items (id TEXT PRIMARY KEY, at INTEGER NOT NULL, json TEXT NOT NULL);
  CREATE TABLE IF NOT EXISTS action_item_seen (key TEXT PRIMARY KEY, at INTEGER NOT NULL);
  CREATE TABLE IF NOT EXISTS action_item_marks (id TEXT PRIMARY KEY, updated_at INTEGER NOT NULL, json TEXT NOT NULL);
`);

/** `prefix…` as a LIKE pattern (`ESCAPE '\\'`), its own wildcards taken literally. */
const startsWith = (prefix: string) => `${prefix.replace(/[\\%_]/g, '\\$&')}%`;

export class SqliteActionItemStore implements ActionItemStore {
  items(): StoredItem[] {
    db.prepare(`DELETE FROM action_items WHERE at < ?`).run(Date.now() - KEEP_MS);
    db.prepare(`DELETE FROM action_item_seen WHERE at < ?`).run(Date.now() - SEEN_KEEP_MS);
    return (db.prepare(`SELECT json FROM action_items ORDER BY at DESC`).all() as { json: string }[]).map((r) => parseJson<StoredItem>(r.json));
  }

  add(items: StoredItem[]): void {
    const ins = db.prepare(`INSERT OR REPLACE INTO action_items (id, at, json) VALUES (?, ?, ?)`);
    for (const i of items) ins.run(i.id, i.at, JSON.stringify(i));
  }

  replace(prefix: string, items: StoredItem[]): void {
    db.prepare(`DELETE FROM action_items WHERE id LIKE ? ESCAPE '\\' AND id NOT IN (SELECT id FROM action_item_marks)`).run(startsWith(prefix));
    this.add(items);
  }

  seen(key: string): boolean {
    return !!db.prepare(`SELECT 1 FROM action_item_seen WHERE key = ?`).get(key);
  }

  markSeen(key: string, at: number): void {
    db.prepare(`INSERT OR REPLACE INTO action_item_seen (key, at) VALUES (?, ?)`).run(key, at);
  }

  lastSeen(prefix: string): number | null {
    const r = db.prepare(`SELECT MAX(at) AS at FROM action_item_seen WHERE key LIKE ? ESCAPE '\\'`).get(startsWith(prefix)) as { at: number | null };
    return r.at ?? null;
  }

  mark(id: string): ItemMark | null {
    const r = db.prepare(`SELECT json FROM action_item_marks WHERE id = ?`).get(id) as { json: string } | undefined;
    return r ? parseJson<ItemMark>(r.json) : null;
  }

  saveMark(mark: ItemMark): void {
    db.prepare(`INSERT OR REPLACE INTO action_item_marks (id, updated_at, json) VALUES (?, ?, ?)`).run(mark.id, Date.now(), JSON.stringify(mark));
  }
}

/** The same in memory (tests). */
export class MemoryActionItemStore implements ActionItemStore {
  private rows = new Map<string, StoredItem>();
  private keys = new Map<string, number>();
  private marks = new Map<string, ItemMark>();
  items() {
    return [...this.rows.values()].sort((a, b) => b.at - a.at);
  }
  add(items: StoredItem[]) {
    for (const i of items) this.rows.set(i.id, i);
  }
  replace(prefix: string, items: StoredItem[]) {
    for (const id of [...this.rows.keys()]) if (id.startsWith(prefix) && !this.marks.has(id)) this.rows.delete(id);
    this.add(items);
  }
  seen(key: string) {
    return this.keys.has(key);
  }
  markSeen(key: string, at: number) {
    this.keys.set(key, at);
  }
  lastSeen(prefix: string) {
    const at = [...this.keys].filter(([k]) => k.startsWith(prefix)).map(([, v]) => v);
    return at.length ? Math.max(...at) : null;
  }
  mark(id: string) {
    return this.marks.get(id) ?? null;
  }
  saveMark(mark: ItemMark) {
    this.marks.set(mark.id, mark);
  }
}
