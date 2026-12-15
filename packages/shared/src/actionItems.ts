// The Overview's Action items card (`GET /api/action-items`, `POST /api/action-items/refresh`, SSE `action-items`): the
// to-dos for the user that Shephrd pulled out of their Granola meetings and Wispr Flow dictation. Read-only on both apps.
// Only the extracted items are kept; the transcripts and dictation they came from are read, used once and dropped.

import type { RequestRecord } from './shephrd.ts';

/** Where an item came from. Slack keeps its own card (`slack.ts`). */
export type ActionItemSource = 'granola' | 'wispr';

/**
 * Per source:
 * - `ready`: the source is set up (the list may be empty).
 * - `not-configured`: Granola has no API key, or Wispr has sent nothing yet (the Mac app's Wispr reader is off).
 * - `error`: the last read failed (`error` says why, never content).
 */
export type ActionItemSourceState = 'ready' | 'not-configured' | 'error';

export interface ActionItemSourceStatus {
  source: ActionItemSource;
  state: ActionItemSourceState;
  /** When this source was last read or last received something (ms epoch), or null. */
  lastAt: number | null;
  error: string | null;
}

/** "Work on it" was used on an item: the ledger request it became, and where that request is now. */
export interface ActionItemWork {
  workspaceId: string;
  requestId: string;
  at: number;
  status: RequestRecord['status'];
  orchestratorId: string | null;
  paneId: string | null;
  sessionLabel: string | null;
}

export interface ActionItem {
  /** `<source>:<note or entry id>:<hash of the summary>`: the same line keeps its id, a reworded one is a new item. */
  id: string;
  source: ActionItemSource;
  /** One plain line, in the extraction model's words (or the sentence's own words when the model didn't answer). */
  summary: string;
  /** The meeting's title, or "Dictation" for Wispr. */
  title: string;
  /** When the meeting or dictation happened (ms epoch). Items are ordered by this, newest first. */
  at: number;
  work: ActionItemWork | null;
}

export interface ActionItemsSummary {
  sources: ActionItemSourceStatus[];
  /** A Granola read is running; an SSE `action-items` event follows. */
  refreshing: boolean;
  /** Newest first; dismissed items are left out. */
  items: ActionItem[];
}

/** `POST /api/action-items/items/:id/work`. */
export interface ActionItemWorkRequest {
  workspaceId: string;
}

export interface ActionItemResult {
  ok: true;
  requestId?: string;
  summary: ActionItemsSummary;
}

/** One dictation the Mac app sends (`POST /api/action-items/wispr/ingest`). `text` is used once and never kept. */
export interface WisprEntry {
  /** Wispr's own id for the dictation. */
  id: string;
  /** When it was dictated (ms epoch). */
  at: number;
  text: string;
}

export interface WisprIngestRequest {
  entries: WisprEntry[];
}

export interface WisprIngestResult {
  ok: true;
  /** Entries that were new (not seen before). */
  accepted: number;
  /** Items they produced. */
  items: number;
  /** New entries over the per-call cap, not read: send the same body again for them. */
  remaining: number;
}
