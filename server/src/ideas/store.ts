import type { Idea, IdeaBrandOption, IdeaEstimate, IdeaItemId, IdeaProgress } from '@shephrd/shared';
import { db, parseJson } from '../store/db.ts';

/**
 * What an idea's IDEA.md can't hold, one row per idea (its folder name): the planning agent's pane, each item's run
 * state (working / review / failed, its artifact, progress and worker pane), the brand options and choice, the estimate,
 * and the graduation record. IDEA.md always wins for whether an item is done and which files exist (`home.ts`); a row
 * for a folder that no longer has an IDEA.md is simply never read.
 */

db.exec(`
  CREATE TABLE IF NOT EXISTS ideas (
    id TEXT PRIMARY KEY,
    json TEXT NOT NULL,
    updated_at INTEGER NOT NULL
  );
`);

/** One item's stored run state. `status` is only ever a run state: `done` comes from IDEA.md. */
export interface StoredItem {
  status?: 'working' | 'review' | 'failed' | null;
  artifactId?: string | null;
  detail?: string | null;
  progress?: IdeaProgress | null;
  paneId?: string | null;
  /** ms; when the current run was asked for (pipeline.ts): its output only counts when written after this. */
  startedAt?: number | null;
  /** ms; when its approval card opened. */
  reviewAt?: number | null;
  /** The brand item is waiting on your go-ahead for its image work (the card shows the estimate). */
  gate?: boolean | null;
  /** The screens item's optional mockups (Codex), which run after it was approved and never block it. */
  mockups?: StoredMockups | null;
}

/** One mockups run: a Codex tab drawing `design/screens/<code>-<slug>.png` per screen of docs/SCREENS.md. */
export interface StoredMockups {
  paneId: string | null;
  startedAt: number;
  total: number;
  /** Set once it ended: the gallery was published, or it stopped short (`IdeaItem.detail` says so). */
  finished?: boolean;
  artifactId?: string | null;
}

export interface StoredIdea {
  id: string;
  agentPaneId?: string | null;
  items?: Partial<Record<IdeaItemId, StoredItem>>;
  brandOptions?: IdeaBrandOption[];
  brandChoice?: number | null;
  estimate?: IdeaEstimate | null;
  graduatedTo?: Idea['graduatedTo'];
  /**
   * The idea as it was when it graduated (graduate.ts), with `root` its new folder: the Ideas list keeps showing it
   * after its folder left the ideas folder (`IdeasHome.list` / `get`).
   */
  graduatedIdea?: Idea | null;
  /** ms; when Shephrd created the idea (absent for one it found). */
  createdAt?: number;
  /** ms; the last change to this row. */
  updatedAt: number;
}

const upsert = db.prepare(
  `INSERT INTO ideas (id, json, updated_at) VALUES (?, ?, ?)
   ON CONFLICT (id) DO UPDATE SET json = excluded.json, updated_at = excluded.updated_at`,
);
const byId = db.prepare(`SELECT json FROM ideas WHERE id = ?`);
const all = db.prepare(`SELECT json FROM ideas`);

export function getStoredIdea(id: string): StoredIdea | null {
  const row = byId.get(id) as { json: string } | undefined;
  return row ? parseJson<StoredIdea>(row.json) : null;
}

export function allStoredIdeas(): Map<string, StoredIdea> {
  const rows = all.all() as unknown as { json: string }[];
  return new Map(rows.map((r) => parseJson<StoredIdea>(r.json)).map((s) => [s.id, s]));
}

/** Merge `patch` into an idea's row (created when missing) and return the row. `items` merge per item. */
export function updateStoredIdea(id: string, patch: Partial<Omit<StoredIdea, 'id' | 'updatedAt'>>, now = Date.now()): StoredIdea {
  const prev = getStoredIdea(id) ?? { id, updatedAt: now };
  const items = { ...(prev.items ?? {}) };
  for (const [k, v] of Object.entries(patch.items ?? {}) as [IdeaItemId, StoredItem][]) items[k] = { ...(items[k] ?? {}), ...v };
  const next: StoredIdea = { ...prev, ...patch, items, id, updatedAt: now };
  upsert.run(id, JSON.stringify(next), now);
  return next;
}
