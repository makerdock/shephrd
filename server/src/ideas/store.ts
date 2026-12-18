import type { Idea, IdeaArchiveReason, IdeaBrandOption, IdeaEstimate, IdeaItemId, IdeaProgress } from '@shephrd/shared';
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
  /** ms; when its approval card opened (an earlier version's review; also the Retry card's time). */
  reviewAt?: number | null;
  /**
   * The brand item was waiting on your go-ahead for its image work (an earlier version's gate). No longer set: the
   * pipeline starts such an item on its own and clears it.
   */
  gate?: boolean | null;
  /** ms; when its idle agent was told once to decide for itself and write its output (pipeline.ts `nudge`). */
  nudgedAt?: number | null;
  /** The screens item's optional mockups (Codex), which run after it was approved and never block it. */
  mockups?: StoredMockups | null;
  /**
   * The brand item of an idea with a landing page runs in two halves (pipeline.ts): `system`, the planning agent
   * extracting `design/brand/DESIGN.md` + tokens from the landing page, then `logos`, Codex drawing the logo options to
   * match. Absent: `system` for such an idea, and an older idea's brand item has only the logos.
   */
  phase?: 'system' | 'logos' | null;
  /** The brand's logos made no progress and are incomplete (pipeline.ts `markStuck`): what was expected and found. */
  stuck?: { expected: string; found: string[] } | null;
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

/**
 * Note ideas (#96): an idea that is only a title and a line, jotted down before it is worth a folder. No folder, no
 * repo, no agent: one row here until you start its checklist (`notes.ts` `startNote`), which makes it a real idea in the
 * ideas folder and drops the row. Ids are `note-<8 hex>`; a folder slug from `slugify` never starts that way in practice,
 * and `IdeasHome` looks folders up first.
 */
db.exec(`
  CREATE TABLE IF NOT EXISTS idea_notes (
    id TEXT PRIMARY KEY,
    title TEXT NOT NULL,
    note TEXT NOT NULL,
    created_at INTEGER NOT NULL,
    updated_at INTEGER NOT NULL
  );
`);

export interface IdeaNote {
  id: string;
  title: string;
  note: string;
  /** ms. */
  createdAt: number;
  /** ms. */
  updatedAt: number;
}

type NoteRow = { id: string; title: string; note: string; created_at: number; updated_at: number };
const noteOf = (r: NoteRow): IdeaNote => ({ id: r.id, title: r.title, note: r.note, createdAt: r.created_at, updatedAt: r.updated_at });
const insertNote = db.prepare(`INSERT INTO idea_notes (id, title, note, created_at, updated_at) VALUES (?, ?, ?, ?, ?)`);
const noteById = db.prepare(`SELECT * FROM idea_notes WHERE id = ?`);
const allNotes = db.prepare(`SELECT * FROM idea_notes ORDER BY created_at DESC`);
const setNote = db.prepare(`UPDATE idea_notes SET title = ?, note = ?, updated_at = ? WHERE id = ?`);
const dropNote = db.prepare(`DELETE FROM idea_notes WHERE id = ?`);

export function insertIdeaNote(n: IdeaNote): IdeaNote {
  insertNote.run(n.id, n.title, n.note, n.createdAt, n.updatedAt);
  return n;
}

export function getIdeaNote(id: string): IdeaNote | null {
  const row = noteById.get(id) as NoteRow | undefined;
  return row ? noteOf(row) : null;
}

/** Every note, newest first. */
export function listIdeaNotes(): IdeaNote[] {
  return (allNotes.all() as unknown as NoteRow[]).map(noteOf);
}

export function updateIdeaNote(id: string, patch: { title: string; note: string }, now = Date.now()): IdeaNote | null {
  setNote.run(patch.title, patch.note, now, id);
  return getIdeaNote(id);
}

/** True when a note was there to delete. */
export function deleteIdeaNote(id: string): boolean {
  return Number(dropNote.run(id).changes) > 0;
}

/**
 * Archived ideas (archive.ts): one row per idea id (a folder name or a note's id), kept apart from `ideas` so archiving
 * never bumps an idea's `updatedAt` and works for notes too. Archiving only sets `archived_at`: the idea's folder and
 * every file in it stay exactly as they are. `last_agent_at` remembers the idea's last agent turn after its pane is gone.
 */
db.exec(`
  CREATE TABLE IF NOT EXISTS idea_archive (
    id TEXT PRIMARY KEY,
    archived_at INTEGER,
    reason TEXT,
    unarchived_at INTEGER,
    last_agent_at INTEGER
  );
`);

export interface IdeaArchiveRow {
  id: string;
  /** ms; null while not archived. */
  archivedAt: number | null;
  reason: IdeaArchiveReason | null;
  /** ms; when it was last unarchived. */
  unarchivedAt: number | null;
  /** ms; the newest agent turn seen for it (a transcript write or status change of any of its agents). */
  lastAgentAt: number | null;
}

type ArchiveRow = { id: string; archived_at: number | null; reason: string | null; unarchived_at: number | null; last_agent_at: number | null };
const REASONS = new Set<string>(['graduated', 'stale', 'manual']);
const archiveOf = (r: ArchiveRow): IdeaArchiveRow => ({
  id: r.id,
  archivedAt: r.archived_at ?? null,
  reason: r.reason && REASONS.has(r.reason) ? (r.reason as IdeaArchiveReason) : null,
  unarchivedAt: r.unarchived_at ?? null,
  lastAgentAt: r.last_agent_at ?? null,
});
const archiveById = db.prepare(`SELECT * FROM idea_archive WHERE id = ?`);
const allArchive = db.prepare(`SELECT * FROM idea_archive`);
const ensureArchive = db.prepare(`INSERT INTO idea_archive (id) VALUES (?) ON CONFLICT (id) DO NOTHING`);
const setArchived = db.prepare(`UPDATE idea_archive SET archived_at = ?, reason = ? WHERE id = ?`);
const setUnarchived = db.prepare(`UPDATE idea_archive SET archived_at = NULL, reason = NULL, unarchived_at = ? WHERE id = ?`);
const bumpAgent = db.prepare(`UPDATE idea_archive SET last_agent_at = ? WHERE id = ? AND (last_agent_at IS NULL OR last_agent_at < ?)`);

export function getIdeaArchive(id: string): IdeaArchiveRow | null {
  const row = archiveById.get(id) as ArchiveRow | undefined;
  return row ? archiveOf(row) : null;
}

export function allIdeaArchive(): Map<string, IdeaArchiveRow> {
  return new Map((allArchive.all() as unknown as ArchiveRow[]).map((r) => [r.id, archiveOf(r)]));
}

export function markIdeaArchived(id: string, reason: IdeaArchiveReason, now = Date.now()): IdeaArchiveRow {
  ensureArchive.run(id);
  setArchived.run(now, reason, id);
  return getIdeaArchive(id)!;
}

export function markIdeaUnarchived(id: string, now = Date.now()): IdeaArchiveRow {
  ensureArchive.run(id);
  setUnarchived.run(now, id);
  return getIdeaArchive(id)!;
}

/** Remember an agent turn at `at` (ms) for the idea; only ever moves forward. True when it moved. */
export function recordIdeaAgentTurn(id: string, at: number): boolean {
  if (!(at > 0)) return false;
  ensureArchive.run(id);
  return Number(bumpAgent.run(at, id, at).changes) > 0;
}
