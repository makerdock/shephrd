import type { SessionRecord } from '@shephrd/shared';
import { db } from './db.ts';

/**
 * Every Session the Workspace agent has started, by tab id, kept after the tab closes: a closed Session leaves live
 * state, but its chat rows ("Closed · Image viewer", "Sent to · Pager top right") still need a name. Written at spawn,
 * reopen and close (workspace-agent/sessions.ts, archive.ts); read by `GET /api/session-records`.
 */

db.exec(`
  CREATE TABLE IF NOT EXISTS session_records (
    id TEXT PRIMARY KEY,
    workspace_id TEXT NOT NULL,
    title TEXT NOT NULL,
    short_name TEXT NOT NULL,
    branch TEXT,
    request_id TEXT,
    closed_id TEXT,
    closed_at INTEGER,
    prs TEXT NOT NULL DEFAULT '[]',
    opened_at INTEGER NOT NULL
  );
  CREATE INDEX IF NOT EXISTS session_records_closed ON session_records (closed_id);
`);

type Row = {
  id: string;
  workspace_id: string;
  title: string;
  short_name: string;
  branch: string | null;
  request_id: string | null;
  closed_id: string | null;
  closed_at: number | null;
  prs: string;
  opened_at: number;
};

const SHORT_MAX_WORDS = 4;
const SHORT_MAX_CHARS = 28;
/** Leading labels that say what kind of work it is, not what it is about. */
const LABEL = /^(?:feature|feat|bug|fix|plan|ops|answer|question|task)\s*[:\-–—]\s*/i;
const FILLER = new Set(['a', 'an', 'the', 'to', 'for', 'of', 'in', 'on', 'and', 'add', 'make']);

/**
 * A Session's name in 2–4 words, from its title ("Feature: add a prompt-enrichment step…" → "Prompt-enrichment step"). Used when
 * the Workspace agent passes no `shortName`: the label is dropped, then filler words from the front, then the rest is
 * cut at four words (and ~28 characters at a word boundary). Never empty: a title of only filler keeps its words.
 */
export function shortenTitle(title: string): string {
  const base = title.trim().replace(LABEL, '').split(/[.:;(\n]/)[0]!.trim() || title.trim();
  const words = base.split(/\s+/).filter(Boolean);
  let start = 0;
  while (start < words.length - 2 && FILLER.has(words[start]!.toLowerCase())) start++;
  const picked: string[] = [];
  for (const w of words.slice(start, start + SHORT_MAX_WORDS)) {
    if (picked.length >= 2 && [...picked, w].join(' ').length > SHORT_MAX_CHARS) break;
    picked.push(w);
  }
  while (picked.length > 2 && FILLER.has(picked[picked.length - 1]!.toLowerCase())) picked.pop();
  const out = picked.join(' ').replace(/[,\s]+$/, '');
  return out ? out[0]!.toUpperCase() + out.slice(1) : title.trim().slice(0, SHORT_MAX_CHARS);
}

/** What the Workspace agent passed, trimmed to one short line; else `shortenTitle(title)`. */
export function resolveShortName(title: string, given?: string | null): string {
  const g = given?.replace(/\s+/g, ' ').trim().slice(0, 40);
  return g || shortenTitle(title);
}

const upsert = db.prepare(
  `INSERT INTO session_records (id, workspace_id, title, short_name, branch, request_id, closed_id, closed_at, prs, opened_at)
   VALUES (?, ?, ?, ?, ?, ?, NULL, NULL, '[]', ?)
   ON CONFLICT (id) DO UPDATE SET workspace_id = excluded.workspace_id, title = excluded.title, short_name = excluded.short_name,
     branch = excluded.branch, request_id = excluded.request_id, closed_id = NULL, closed_at = NULL, prs = '[]', opened_at = excluded.opened_at`,
);
const byId = db.prepare(`SELECT * FROM session_records WHERE id = ?`);
const byClosed = db.prepare(`SELECT * FROM session_records WHERE closed_id = ?`);
const markClosed = db.prepare(`UPDATE session_records SET closed_id = ?, closed_at = ?, prs = ? WHERE id = ?`);

const toRecord = (r: Row): SessionRecord => ({
  id: r.id,
  workspaceId: r.workspace_id,
  title: r.title,
  shortName: r.short_name,
  branch: r.branch,
  requestId: r.request_id,
  closedId: r.closed_id,
  closedAt: r.closed_at,
  prs: JSON.parse(r.prs) as SessionRecord['prs'],
  openedAt: r.opened_at,
});

/** A Session came up (spawn) or came back (reopen) as tab `id`. */
export function recordOpened(o: { id: string; workspaceId: string; title: string; shortName?: string | null; branch: string | null; requestId: string | null }): SessionRecord {
  const shortName = resolveShortName(o.title, o.shortName);
  upsert.run(o.id, o.workspaceId, o.title, shortName, o.branch, o.requestId, Date.now());
  return toRecord(byId.get(o.id) as Row);
}

/** Tab `id` was closed as closed Session `closedId`. A tab never recorded at spawn (a Project opened by hand) gets its record now. */
export function recordClosedAs(o: { id: string; workspaceId: string; title: string; shortName?: string | null; branch: string | null; requestId: string | null; closedId: string; closedAt: number; prs: SessionRecord['prs'] }): void {
  if (!byId.get(o.id)) recordOpened(o);
  markClosed.run(o.closedId, o.closedAt, JSON.stringify(o.prs), o.id);
}

/** The close recorded as `closedId` did not happen: its Session is open again. */
export function clearClosed(closedId: string): void {
  db.prepare(`UPDATE session_records SET closed_id = NULL, closed_at = NULL, prs = '[]' WHERE closed_id = ?`).run(closedId);
}

/** The record for a tab id or a closed-session id (`cs_…`); null when there is none. */
export function getRecord(id: string): SessionRecord | null {
  const row = (byId.get(id) ?? byClosed.get(id)) as Row | undefined;
  return row ? toRecord(row) : null;
}

/** Records for these ids, keyed by the id asked for; unknown ids (and ones `fallback` can't name) are left out. */
export function recordsFor(ids: Iterable<string>, fallback: (id: string) => SessionRecord | null = () => null): Record<string, SessionRecord> {
  const out: Record<string, SessionRecord> = {};
  for (const id of ids) {
    const r = getRecord(id) ?? fallback(id);
    if (r) out[id] = r;
  }
  return out;
}
