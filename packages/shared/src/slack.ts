// The Overview's Slack summary (`GET /api/slack-summary`, `POST /api/slack-summary/refresh`, SSE `slack-summary`).
// Read through Composio's Slack tools with the user's own connection; Shephrd never posts, reacts or marks anything read.

/**
 * - `ready`: Slack is connected and `groups` is the summary (possibly empty: nothing in the window).
 * - `no-composio`: no Composio API key yet (Settings → Apps).
 * - `not-connected`: Composio is set up but Slack isn't connected (`POST /api/composio/connect` with `toolkit: 'slack'`).
 * - `error`: the last read failed (`error` says why); `groups` keeps the last good summary, if any.
 */
export type SlackSummaryState = 'ready' | 'no-composio' | 'not-connected' | 'error';

/** Why a conversation made the summary. */
export type SlackSummaryReason = 'dm' | 'mention' | 'thread' | 'active';

/** One line of the summary: who said it, a one-line gist, and where to open it. */
export interface SlackSummaryItem {
  id: string;
  /** Display name of who said it (the author of the newest message the line is about). */
  who: string;
  /** One line, in the summary model's words (or the message's own first line when the model didn't answer). */
  gist: string;
  /** When it was said (ms epoch): the newest message the line is about. */
  at: number;
  /** Slack's permalink to that message (opens in Slack), or null when Slack gave none. */
  permalink: string | null;
  /** It mentions the user. */
  mention: boolean;
}

/** One conversation (a channel, a DM or a group DM) with its lines, newest first. */
export interface SlackSummaryGroup {
  /** The Slack conversation id. */
  id: string;
  /** `#general`, or the other person's name for a DM, or the names for a group DM. */
  channel: string;
  kind: 'channel' | 'dm' | 'group-dm';
  reasons: SlackSummaryReason[];
  /** The newest message in it within the window (ms epoch). Groups are ordered by this, newest first. */
  lastActivityAt: number;
  /** Messages in it within the window (the user's own included). */
  messages: number;
  /** Newest first. */
  items: SlackSummaryItem[];
}

export interface SlackSummary {
  state: SlackSummaryState;
  /**
   * The window's start (ms epoch): whichever is earlier of local midnight today and 12 hours ago (at 9 AM it is
   * 9 PM yesterday; at 6 PM it is midnight).
   */
  windowStart: number;
  /** When this summary was read from Slack (ms epoch), or null before the first read. */
  generatedAt: number | null;
  /** A refresh is running; an SSE `slack-summary` event follows when it finishes. */
  refreshing: boolean;
  /** `model`: grouped and summarised by the cheap model. `facts`: the messages' own lines (the model didn't answer). */
  source: 'model' | 'facts';
  /** Newest activity first. */
  groups: SlackSummaryGroup[];
  /** Why the last read failed (state `error`), never message content. */
  error: string | null;
  /** The Slack workspace's name, when known. */
  team: string | null;
}
