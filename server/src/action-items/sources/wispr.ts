import type { WisprEntry } from '@shephrd/shared';

/**
 * Wispr Flow has no API for dictation history, so the Mac app reads Wispr's local database (read-only, opt-in) and posts
 * the new dictations to `POST /api/action-items/wispr/ingest`; the same route takes the file from Wispr's own
 * "Download your data" export. This turns either body into entries. The text is used once and never kept.
 */

/** New entries read per call (`ActionItems.ingestWispr`, which answers how many `remaining`). */
export const MAX_ENTRIES = 25;
export const MAX_ENTRY_TEXT = 3_000;
export const MIN_ENTRY_TEXT = 20;

type Json = Record<string, unknown>;
const ms = (v: unknown): number => {
  if (typeof v === 'number') return v < 1e12 ? v * 1000 : v;
  const t = Date.parse(typeof v === 'string' ? v : '');
  return Number.isFinite(t) ? t : 0;
};

/** One loose record (our own `{id, at, text}`, or an export row with another spelling) → an entry. */
export function toEntry(raw: unknown, index: number): WisprEntry | null {
  const r = raw as Json;
  if (!r || typeof r !== 'object') return null;
  const textOf = [r.text, r.formattedText, r.formatted_text, r.transcript, r.asrText, r.asr_text].find((t) => typeof t === 'string' && t.trim());
  if (typeof textOf !== 'string') return null;
  const at = ms(r.at ?? r.timestamp ?? r.createdAt ?? r.created_at ?? r.time);
  const id = String(r.id ?? r.uuid ?? r.transcriptEntityId ?? `${at}-${index}`);
  return { id: id.slice(0, 120), at: at || Date.now(), text: textOf.slice(0, MAX_ENTRY_TEXT) };
}

/** The request body → entries, or a message saying what's wrong. `entries` is ours; `export` is the "Download your data" JSON. */
export function readIngest(body: unknown): { entries: WisprEntry[] } | { error: string } {
  const b = body as { entries?: unknown; export?: unknown } | null;
  let list: unknown = b?.entries;
  if (list === undefined && b?.export !== undefined) {
    const e = b.export as Json | unknown[];
    list = Array.isArray(e) ? e : (e?.dictations ?? e?.history ?? e?.entries ?? e?.transcripts);
  }
  if (!Array.isArray(list)) return { error: 'Send {"entries": [{"id", "at", "text"}]} or {"export": <Wispr data export>}' };
  const entries = list.map(toEntry).filter((e): e is WisprEntry => !!e);
  return { entries };
}
