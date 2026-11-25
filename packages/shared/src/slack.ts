// The Overview's Slack card (`GET /api/slack-summary`, `POST /api/slack-summary/refresh`, SSE `slack-summary`): a triage
// list of the bug reports, feature requests and asks for the user in their Slack since the window's start.
// Read through Composio's Slack tools with the user's own connection; Shephrd never posts, reacts or marks anything read.

import type { RequestRecord } from './shephrd.ts';

/**
 * - `ready`: Slack is connected and `items` is the triage list (possibly empty: nothing actionable; the app hides the card).
 * - `no-composio`: no Composio API key yet (Settings → Apps).
 * - `not-connected`: Composio is set up but Slack isn't connected (`POST /api/composio/connect` with `toolkit: 'slack'`).
 * - `error`: the last read failed (`error` says why); `items` keeps the last good list, if any.
 */
export type SlackSummaryState = 'ready' | 'no-composio' | 'not-connected' | 'error';

/** What an item is: something broken, something wanted, or a question / request for the user. */
export type SlackTriageKind = 'bug' | 'feature' | 'ask';

/** Why a message counts as addressed to the user (only those can make an `ask`). */
export type SlackAddressReason = 'dm' | 'mention' | 'name' | 'thread';

/** "Work on it" was used on an item: the ledger request it became, and where that request is now. */
export interface SlackTriageWork {
  workspaceId: string;
  /** The ledger request (`RequestRecord.id`) the server opened and handed to the Workspace agent. */
  requestId: string;
  /** When "Work on it" was used (ms epoch). */
  at: number;
  /** The request's live status. */
  status: RequestRecord['status'];
  /** The Session the Workspace agent started for it, once it has (the app opens it); else null (open the Workspace agent). */
  orchestratorId: string | null;
  paneId: string | null;
  /** The Session's tab name. */
  sessionLabel: string | null;
}

/** One actionable thing from Slack. Several messages about the same thing are one item. */
export interface SlackTriageItem {
  /** Stable across refreshes: the oldest Slack message it covers (`<channel id>:<ts>`). */
  id: string;
  kind: SlackTriageKind;
  /** One plain line, in the triage model's words (or the message's own first line when the model didn't answer). */
  summary: string;
  /** Display name of who asked (the author of the message the item is about). */
  who: string;
  /** `#general`, or the other person's name for a DM, or the names for a group DM. */
  channel: string;
  channelKind: 'channel' | 'dm' | 'group-dm';
  /** When it was asked (ms epoch): the message the item is about. Items are ordered by this, newest first. */
  at: number;
  /** Slack's permalink to that message (opens in Slack), or null when Slack gave none. */
  permalink: string | null;
  /** How many Slack messages it covers (1 unless several were about the same thing). */
  messages: number;
  /** Why it's addressed to the user (empty for a bug or feature seen in a channel). */
  addressed: SlackAddressReason[];
  /** Set after "Work on it": the request it became. */
  work: SlackTriageWork | null;
}

export interface SlackSummary {
  state: SlackSummaryState;
  /**
   * The window's start (ms epoch): whichever is earlier of local midnight today and 12 hours ago (at 9 AM it is
   * 9 PM yesterday; at 6 PM it is midnight).
   */
  windowStart: number;
  /** When this list was read from Slack (ms epoch), or null before the first read. */
  generatedAt: number | null;
  /** A refresh is running; an SSE `slack-summary` event follows when it finishes. */
  refreshing: boolean;
  /** `model`: picked and worded by the cheap model. `facts`: picked by keywords, the messages' own lines (the model didn't answer). */
  source: 'model' | 'facts';
  /** Newest first; dismissed items are left out. */
  items: SlackTriageItem[];
  /** Why the last read failed (state `error`), never message content. */
  error: string | null;
  /** The Slack workspace's name, when known. */
  team: string | null;
}

/** `POST /api/slack-summary/items/:id/work`: hand the item to that Workspace's agent as a new request. */
export interface SlackWorkRequest {
  workspaceId: string;
}

/** The answer to "Work on it" and "Dismiss": the list as it is now (the same goes out as SSE `slack-summary`). */
export interface SlackItemResult {
  ok: true;
  /** "Work on it": the request it became. */
  requestId?: string;
  summary: SlackSummary;
}
