/**
 * Granola's official public API (https://docs.granola.ai), read-only: `GET /v1/notes` (a page of the user's notes,
 * `updated_after`, `cursor`) and `GET /v1/notes/{id}` (one note with its summary; `include=transcript` adds the
 * transcript). Auth is a personal API key (`grn_…`) as a Bearer token, from `GRANOLA_API_KEY`. Only GET is ever sent.
 * The response shapes are read defensively (field names tried in turn) because they were not checked against a live key.
 */

export const GRANOLA_BASE = 'https://public-api.granola.ai/v1';
const PAGE_SIZE = 30;
/** A stop for a cursor that never ends. Pages of notes already read must be paged past to reach a backlog behind them. */
const MAX_PAGES = 20;

export interface GranolaNote {
  id: string;
  title: string;
  /** Last change (ms epoch): the key for "already read". */
  updatedAt: number;
  /** When the meeting happened (ms epoch). */
  at: number;
  /** The summary, else the transcript, as plain text. Used once, never kept. */
  text: string;
}

type Json = Record<string, unknown>;
const str = (v: unknown): string => (typeof v === 'string' ? v : '');
const ms = (v: unknown): number => {
  const t = typeof v === 'number' ? v : Date.parse(str(v));
  return Number.isFinite(t) ? t : 0;
};

function transcriptText(t: unknown): string {
  if (typeof t === 'string') return t;
  if (Array.isArray(t)) return t.map((s) => (typeof s === 'string' ? s : str((s as Json)?.text))).filter(Boolean).join('\n');
  return '';
}

export function parseNote(raw: unknown): GranolaNote | null {
  const n = raw as Json;
  const id = str(n?.id);
  if (!id) return null;
  const updatedAt = ms(n.updated_at ?? n.updatedAt) || ms(n.created_at ?? n.createdAt);
  const at = ms(n.created_at ?? n.createdAt ?? n.meeting_date) || updatedAt;
  const summary = str(n.summary_markdown ?? n.summary ?? n.summary_text ?? n.notes_markdown ?? n.notes);
  const text = summary.trim() || transcriptText(n.transcript);
  return { id, title: str(n.title) || 'Untitled meeting', updatedAt, at, text };
}

export type FetchLike = typeof fetch;

async function get(fetchImpl: FetchLike, key: string, path: string): Promise<Json> {
  const res = await fetchImpl(`${GRANOLA_BASE}${path}`, { method: 'GET', headers: { authorization: `Bearer ${key}`, accept: 'application/json' } });
  if (!res.ok) throw new Error(res.status === 401 || res.status === 403 ? `Granola refused the API key (${res.status})` : `Granola answered ${res.status}`);
  return (await res.json()) as Json;
}

/**
 * Notes updated since `since` (newest first, at most `limit`), each with its text. `skip` says which (id, updatedAt) were
 * already read, so their bodies aren't fetched again. `complete` is false when the read stopped before the last note.
 */
export async function readGranolaNotes(fetchImpl: FetchLike, key: string, since: number, skip: (id: string, updatedAt: number) => boolean, limit = 20): Promise<{ notes: GranolaNote[]; complete: boolean }> {
  const out: GranolaNote[] = [];
  let cursor = '';
  for (let page = 0; page < MAX_PAGES; page++) {
    const q = new URLSearchParams({ page_size: String(PAGE_SIZE), updated_after: new Date(since).toISOString() });
    if (cursor) q.set('cursor', cursor);
    const body = await get(fetchImpl, key, `/notes?${q}`);
    const list = (body.notes ?? body.data ?? body.items ?? []) as unknown[];
    for (const raw of Array.isArray(list) ? list : []) {
      const head = parseNote(raw);
      if (!head || skip(head.id, head.updatedAt)) continue;
      if (out.length >= limit) return { notes: out, complete: false };
      let note = head;
      if (!note.text) {
        const full = parseNote(await get(fetchImpl, key, `/notes/${encodeURIComponent(head.id)}?include=transcript`));
        if (full) note = { ...head, text: full.text };
      }
      out.push(note);
    }
    cursor = str(body.cursor ?? body.next_cursor ?? body.nextCursor);
    if (!cursor) return { notes: out, complete: true };
  }
  return { notes: out, complete: false };
}
