import { createHash } from 'node:crypto';
import type { SlackAddressReason, SlackSummary, SlackTriageItem, SlackTriageKind, SlackTriageWork } from '@shephrd/shared';
import { redact, redactDeep } from '../redact.ts';

/**
 * The Overview's Slack card (`GET /api/slack-summary`): a **triage list** of what in the user's Slack needs them, since
 * **whichever is earlier of local midnight today and 12 hours ago** (`windowStart`), newest first. Only three kinds:
 * bug reports, feature requests, and asks addressed to the user. Nothing actionable → an empty list (the apps hide the card).
 *
 * - **Reads only.** Slack is reached through Composio with the user's own connection, and only the tools in
 *   `READ_TOOLS` can run: who the user is (`SLACK_TEST_AUTH`, then `SLACK_RETRIEVE_DETAILED_USER_INFORMATION` for their
 *   real and display names, once per connection) and Slack's message search (`SLACK_SEARCH_MESSAGES`, sorted newest
 *   first, 100 a page, at most `MAX_PAGES` pages, stopping at the window's start). Nothing is posted, reacted to or marked read.
 * - **Addressed to the user** (`addressedBy`): a DM or group DM, an @-mention of their Slack user id, a message that
 *   names them (their first, display or user name as a word), or a reply in a thread they posted in or started.
 *   Only those messages can make an `ask`; bugs and features can come from any conversation.
 * - **Triage** (`candidates` → `describeCandidates` → `readTriage`): one tool-less Haiku turn (like the standups) reads
 *   the newest `MAX_CANDIDATES` messages from others (addressed ones first, the user's own as context) and answers
 *   `{kind, ref, refs, summary}` per item, several messages about one thing merged into one item. Who, where, when and
 *   the permalink always come from Slack's data, never the model; an `ask` with no addressed message is dropped. A failed
 *   or unreadable answer falls back to keywords over the messages themselves (`factsTriage`, `source: 'facts'`).
 * - **Dedupe** (`buildItems`): items sharing a message are one; an item's id is its oldest message, so it stays the
 *   same as newer messages about it arrive.
 * - **Marks** (`TriageMarks`, SQLite in production: `triage-store.ts`): Dismiss hides an item for good, "Work on it"
 *   ties it to the ledger request it became (`work`, with the request's live status). A mark covers every message of
 *   its item, so a later item that shares one keeps it.
 * - **Caching**: in memory. A scheduled refresh every `REFRESH_MS` (15 min) while Slack is connected, plus the
 *   Refresh button, never more than once per `MIN_GAP_MS`; the model runs again only when the messages changed
 *   (`fingerprint`). Each refresh is ≤ 1 + `MAX_PAGES` Composio calls (Slack's search is Tier 2: 20 a minute).
 * - **Not connected**: `no-composio` (no API key) or `not-connected` (no ACTIVE Slack connection), re-checked at most
 *   every `MIN_GAP_MS`, so the app can offer "Connect Slack".
 * - **Privacy**: message text is never logged; errors carry Composio's status and message only. Text is redacted
 *   (`redact.ts`) before the model reads it, before it is handed to the Workspace agent, and the whole list again
 *   before it is served.
 *
 * Importable without Composio, SQLite or the Agent SDK (tests): the Slack calls, the connection check, the triage
 * model, the marks and the request lookup are injected.
 */

const MINUTE = 60_000;
const HOUR = 60 * MINUTE;
export const REFRESH_MS = 15 * MINUTE;
export const MIN_GAP_MS = MINUTE;
export const MAX_PAGES = 3;
const PAGE_SIZE = 100;
/** Messages from others the model reads (addressed ones first). */
export const MAX_CANDIDATES = 120;
/** The user's own messages it reads as context (were they already answered?). */
const MAX_CONTEXT = 40;
const MAX_ITEMS = 20;
const MAX_FACTS = 8;

/** The only Composio tools this module ever runs. */
export const READ_TOOLS = new Set(['SLACK_TEST_AUTH', 'SLACK_RETRIEVE_DETAILED_USER_INFORMATION', 'SLACK_SEARCH_MESSAGES']);

// ---- The window -------------------------------------------------------------------------------

/** `t` as wall-clock fields in `timeZone`. */
function wall(t: number, timeZone: string) {
  const parts = new Intl.DateTimeFormat('en-US', {
    timeZone,
    hourCycle: 'h23',
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
    hour: '2-digit',
    minute: '2-digit',
    second: '2-digit',
  }).formatToParts(new Date(t));
  const n = (type: string) => Number(parts.find((p) => p.type === type)?.value ?? 0);
  return { y: n('year'), m: n('month'), d: n('day'), h: n('hour') % 24, mi: n('minute'), s: n('second') };
}

/** How far `timeZone`'s wall clock is ahead of UTC at `t` (ms). */
function offset(t: number, timeZone: string): number {
  const w = wall(t, timeZone);
  return Date.UTC(w.y, w.m - 1, w.d, w.h, w.mi, w.s) - Math.floor(t / 1000) * 1000;
}

/** Local midnight of `now`'s day in `timeZone` (ms epoch), correct across DST changes. */
export function startOfLocalDay(now: number, timeZone: string): number {
  const w = wall(now, timeZone);
  const utcMidnight = Date.UTC(w.y, w.m - 1, w.d);
  // Two passes: the offset at midnight can differ from the offset now (a DST change during the day).
  let t = utcMidnight - offset(now, timeZone);
  t = utcMidnight - offset(t, timeZone);
  return t;
}

/** Whichever is earlier: local midnight today, or 12 hours ago. */
export function windowStart(now: number, timeZone: string = localTimeZone()): number {
  return Math.min(startOfLocalDay(now, timeZone), now - 12 * HOUR);
}

export const localTimeZone = () => Intl.DateTimeFormat().resolvedOptions().timeZone || 'UTC';

/** `YYYY-MM-DD` of `t` in `timeZone`. */
function ymd(t: number, timeZone: string): string {
  const w = wall(t, timeZone);
  return `${w.y}-${String(w.m).padStart(2, '0')}-${String(w.d).padStart(2, '0')}`;
}

/**
 * Slack's search filters by whole days (`after:` excludes the day named) in the Slack user's own time zone, which can
 * differ from this Mac's: start a day early, and cut at the exact window start afterwards.
 */
export function searchQuery(start: number, timeZone: string): string {
  return `after:${ymd(start - 24 * HOUR, timeZone)}`;
}

// ---- Slack's data -----------------------------------------------------------------------------

/** One message as `SLACK_SEARCH_MESSAGES` returns it (the fields read here). */
export interface SlackMatch {
  ts?: string;
  text?: string;
  user?: string | null;
  username?: string;
  permalink?: string;
  channel?: { id?: string; name?: string; is_im?: boolean; is_mpim?: boolean; is_private?: boolean };
}

export interface SlackSearchPage {
  messages?: { matches?: SlackMatch[]; paging?: { page?: number; pages?: number } };
}

export interface SlackIdentity {
  userId: string;
  /** Their Slack user name (the handle). */
  name: string | null;
  team: string | null;
  /** The words that name them in a message (first, display and user name, lower case); from the user lookup. */
  names?: string[];
}

/** One message, cleaned. */
export interface Msg {
  ref: string;
  channelId: string;
  ts: string;
  at: number;
  who: string;
  userId: string | null;
  text: string;
  permalink: string | null;
  threadTs: string | null;
  mine: boolean;
  mention: boolean;
}

export type ChannelKind = SlackTriageItem['channelKind'];

/** A message from someone else the triage reads: where it was, and why (if at all) it is addressed to the user. */
export interface Candidate extends Msg {
  channel: string;
  channelKind: ChannelKind;
  addressed: SlackAddressReason[];
}

const tsMs = (ts: string) => Math.round(Number(ts) * 1000);

/** Slack's markup as plain text: `<@U1>` → `@name`, `<#C1|x>` → `#x`, `<url|label>` → label, entities decoded. */
export function plainText(text: string, names: ReadonlyMap<string, string>): string {
  return text
    .replace(/<@([UW][A-Z0-9]+)(?:\|([^>]*))?>/g, (_m, id: string, label?: string) => `@${label || names.get(id) || 'someone'}`)
    .replace(/<#[A-Z0-9]+\|([^>]*)>/g, (_m, name: string) => `#${name}`)
    .replace(/<!(here|channel|everyone)(?:\|[^>]*)?>/g, '@$1')
    .replace(/<!subteam\^[A-Z0-9]+(?:\|([^>]*))?>/g, (_m, l?: string) => l || '@group')
    .replace(/<(https?:[^|>]+)\|([^>]+)>/g, '$2')
    .replace(/<(https?:[^>]+)>/g, '$1')
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&amp;/g, '&')
    .replace(/\s+/g, ' ')
    .trim();
}

const threadOf = (permalink: string | undefined): string | null => {
  const m = permalink?.match(/[?&]thread_ts=([\d.]+)/);
  return m ? m[1]! : null;
};

/** The search's matches within the window, cleaned, deduplicated and newest first. */
export function toMessages(matches: SlackMatch[], me: SlackIdentity, start: number): Msg[] {
  const names = new Map<string, string>();
  for (const m of matches) if (typeof m.user === 'string' && m.username) names.set(m.user, m.username);
  if (me.name) names.set(me.userId, me.name);
  const seen = new Set<string>();
  const out: Msg[] = [];
  for (const m of matches) {
    const channelId = m.channel?.id;
    if (!m.ts || !channelId || !Number.isFinite(Number(m.ts))) continue;
    const at = tsMs(m.ts);
    if (at < start) continue;
    const ref = `${channelId}:${m.ts}`;
    if (seen.has(ref)) continue;
    seen.add(ref);
    const raw = m.text ?? '';
    const userId = typeof m.user === 'string' ? m.user : null;
    out.push({
      ref,
      channelId,
      ts: m.ts,
      at,
      who: m.username || (userId ? names.get(userId) : undefined) || 'Someone',
      userId,
      text: plainText(raw, names),
      permalink: typeof m.permalink === 'string' && m.permalink.startsWith('https://') ? m.permalink : null,
      threadTs: threadOf(m.permalink),
      mine: userId === me.userId,
      mention: raw.includes(`<@${me.userId}`),
    });
  }
  return out.sort((a, b) => b.at - a.at);
}

/** A conversation's name: `#name`, the other person for a DM, the others for a group DM. */
function label(c: SlackMatch['channel'], msgs: Msg[], me: SlackIdentity): { channel: string; kind: ChannelKind } {
  if (c?.is_im) {
    const other = msgs.find((m) => !m.mine)?.who;
    return { channel: other ?? 'Direct message', kind: 'dm' };
  }
  if (c?.is_mpim) {
    const fromName = (c.name ?? '')
      .replace(/^mpdm-/, '')
      .replace(/-\d+$/, '')
      .split('--')
      .filter((n) => n && n !== me.name);
    const others = fromName.length ? fromName : [...new Set(msgs.filter((m) => !m.mine).map((m) => m.who))];
    return { channel: others.join(', ') || 'Group DM', kind: 'group-dm' };
  }
  return { channel: c?.name ? `#${c.name}` : 'A channel', kind: 'channel' };
}

const escapeRe = (s: string) => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');

/**
 * The words that name the user, from Slack's user record: the first word of their real name, their display name and
 * their user name (lower case, at least 3 letters, deduplicated). `Utkarsh Bhimte` / `utkarsh` → `['utkarsh']`.
 */
export function namesOf(user: { name?: string | null; real_name?: string | null; profile?: { real_name?: string | null; display_name?: string | null; first_name?: string | null } } | null | undefined, handle: string | null): string[] {
  const raw = [user?.profile?.first_name, user?.real_name?.split(/\s+/)[0], user?.profile?.real_name?.split(/\s+/)[0], user?.profile?.display_name, user?.name, handle];
  const out = new Set<string>();
  for (const r of raw) {
    const w = (r ?? '').trim().toLowerCase();
    if (w.length >= 3) out.add(w);
  }
  return [...out];
}

/** Why `m` is addressed to the user, if it is. */
export function addressedBy(m: Msg, kind: ChannelKind, me: SlackIdentity, myThreads: ReadonlySet<string>): SlackAddressReason[] {
  const out: SlackAddressReason[] = [];
  if (kind !== 'channel') out.push('dm');
  if (m.mention) out.push('mention');
  const names = me.names?.length ? me.names : me.name ? [me.name.toLowerCase()] : [];
  // An @-mention reads as `@name` in the plain text: that's the mention, not a second reason.
  if (!m.mention && names.some((n) => new RegExp(`(^|[^\\p{L}\\p{N}_])${escapeRe(n)}($|[^\\p{L}\\p{N}_])`, 'iu').test(m.text))) out.push('name');
  if (m.threadTs && m.threadTs !== m.ts && myThreads.has(m.threadTs)) out.push('thread');
  return out;
}

/**
 * Every message from others in the window, with where it was and why it is addressed to the user, newest first:
 * addressed ones first up to `MAX_CANDIDATES`, the rest after. Plus the user's own messages (`context`, newest
 * `MAX_CONTEXT`) so the model can tell what they already answered.
 */
export function candidates(matches: SlackMatch[], me: SlackIdentity, start: number): { candidates: Candidate[]; context: Candidate[] } {
  const msgs = toMessages(matches, me, start);
  const channels = new Map<string, SlackMatch['channel']>();
  for (const m of matches) if (m.channel?.id && !channels.has(m.channel.id)) channels.set(m.channel.id, m.channel);
  // Threads the user is in: they posted in it, or started it.
  const myThreads = new Set<string>();
  for (const m of msgs) if (m.mine) myThreads.add(m.threadTs ?? m.ts);
  const by = new Map<string, Msg[]>();
  for (const m of msgs) (by.get(m.channelId) ?? by.set(m.channelId, []).get(m.channelId)!).push(m);
  const labels = new Map<string, { channel: string; kind: ChannelKind }>();
  for (const [id, list] of by) labels.set(id, label(channels.get(id), list, me));
  const all: Candidate[] = msgs
    .filter((m) => m.text)
    .map((m) => {
      const l = labels.get(m.channelId)!;
      return { ...m, channel: l.channel, channelKind: l.kind, addressed: m.mine ? [] : addressedBy(m, l.kind, me, myThreads) };
    });
  const others = all.filter((m) => !m.mine);
  const addressed = others.filter((m) => m.addressed.length);
  const rest = others.filter((m) => !m.addressed.length);
  const picked = [...addressed, ...rest].slice(0, MAX_CANDIDATES).sort((a, b) => b.at - a.at);
  const chans = new Set(picked.map((m) => m.channelId));
  const context = all.filter((m) => m.mine && chans.has(m.channelId)).slice(0, MAX_CONTEXT);
  return { candidates: picked, context };
}

// ---- Triage -----------------------------------------------------------------------------------

/** One item as the model (or the keywords) found it: `ref` is the message it is about, `refs` every message it covers. */
export interface TriageDraft {
  kind: SlackTriageKind;
  ref: string;
  refs: string[];
  summary: string;
}

/** Candidates (and the user's own messages as context) → items, or null when the model failed (keywords take over). */
export type Triager = (messages: Candidate[], context: Candidate[], me: SlackIdentity) => Promise<TriageDraft[] | null>;

const clip = (s: string, n: number) => (s.length > n ? `${s.slice(0, n - 1)}…` : s);
const KINDS = new Set<SlackTriageKind>(['bug', 'feature', 'ask']);

/** What the model reads: each conversation with its messages, oldest first, by short refs (`m3`). */
export function describeCandidates(messages: Candidate[], context: Candidate[]): { text: string; refs: Map<string, string> } {
  const refs = new Map<string, string>();
  const byChannel = new Map<string, Candidate[]>();
  for (const m of [...messages, ...context].sort((a, b) => a.at - b.at)) (byChannel.get(m.channelId) ?? byChannel.set(m.channelId, []).get(m.channelId)!).push(m);
  let n = 0;
  const text = [...byChannel.values()]
    .map((list) => {
      const first = list[0]!;
      const head = first.channelKind === 'channel' ? first.channel : `${first.channelKind === 'dm' ? 'DM with' : 'Group DM with'} ${first.channel}`;
      const lines = list.map((m) => {
        const mid = `m${++n}`;
        refs.set(mid, m.ref);
        const flags = [
          m.mine ? 'the user' : null,
          m.addressed.length ? `to the user: ${m.addressed.join('+')}` : null,
          m.threadTs && m.threadTs !== m.ts ? 'thread reply' : null,
        ].filter(Boolean);
        return `${mid} | ${new Date(m.at).toISOString().slice(11, 16)}Z | ${m.who}${flags.length ? ` (${flags.join(', ')})` : ''}: ${clip(m.text, 300)}`;
      });
      return `[${head}]\n${lines.join('\n')}`;
    })
    .join('\n\n');
  return { text: redact(text), refs };
}

export function triagePrompt(described: string, me: SlackIdentity): string {
  const who = me.names?.[0] ?? me.name ?? 'the user';
  return (
    `You triage the Slack of the user (${who}) for their dashboard. From the messages below pick ONLY actionable items:\n` +
    `- "bug": someone reports something broken, failing or wrong (any conversation).\n` +
    `- "feature": someone asks for a new feature or a change in how a product works (any conversation).\n` +
    `- "ask": a question or request for the user to do, decide, review or answer something. ONLY from messages marked ` +
    `"to the user" (a DM, an @-mention, their name, or a reply in their thread), and only when it really asks them something.\n` +
    `Skip everything else: FYIs, status updates, announcements, chatter, thanks, greetings, anything the user (or someone) ` +
    `already answered or resolved later in the conversation, and the user's own messages (they are context only).\n` +
    `Several messages about the same thing are ONE item: list all their ids in "refs", and set "ref" to the message ` +
    `that states it best (usually the first). "summary" is one plain line under 90 characters, no name at the start ` +
    `(who asked is shown next to it), no Slack markup. Use ONLY the messages below; never invent anything. ` +
    `Nothing actionable → {"items": []}.\n` +
    `Answer ONLY with JSON: {"items": [{"kind": "bug", "ref": "m3", "refs": ["m1", "m3"], "summary": "..."}]}.\n\n${described}`
  );
}

/** The model's reply (possibly fenced, with words around it) → drafts. Null when unusable; `[]` is a real "nothing". */
export function readTriage(reply: string, refs: Map<string, string>): TriageDraft[] | null {
  const m = reply.match(/\{[\s\S]*\}/);
  if (!m) return null;
  let j: unknown;
  try {
    j = JSON.parse(m[0]);
  } catch {
    return null;
  }
  const items = (j as { items?: unknown })?.items;
  if (!Array.isArray(items)) return null;
  const out: TriageDraft[] = [];
  for (const it of items) {
    const o = it as { kind?: unknown; ref?: unknown; refs?: unknown; summary?: unknown };
    const kind = String(o?.kind ?? '').toLowerCase() as SlackTriageKind;
    const ref = refs.get(String(o?.ref ?? ''));
    if (!KINDS.has(kind) || !ref || typeof o.summary !== 'string' || !o.summary.trim()) continue;
    const more = Array.isArray(o.refs) ? o.refs.map((r) => refs.get(String(r))).filter((r): r is string => !!r) : [];
    out.push({ kind, ref, refs: [...new Set([ref, ...more])], summary: clip(o.summary.replace(/\s+/g, ' ').trim(), 160) });
  }
  return out;
}

const BUG = /\b(bug|broken|breaks?|crash(es|ed|ing)?|errors?|fail(s|ed|ing)?|not working|(does|is|do|are)n'?t (work|load|show)\w*|regression|stuck)\b/i;
const FEATURE = /\b(feature request|would be (nice|great|cool)|it'?d be (nice|great)|can (we|you) (add|have|get|support)|could (we|you) (add|have|get|support)|please add|support for|wish (it|we|there))\b/i;
const ASK = /\?|\b(can you|could you|would you|please|pls|need you|lmk|let me know|thoughts|review|approve)\b/i;

/** The keyword fallback: each message on its own, its own first line as the summary, at most `MAX_FACTS`. */
export function factsTriage(messages: Candidate[]): TriageDraft[] {
  const out: TriageDraft[] = [];
  for (const m of messages) {
    if (m.mine) continue;
    const kind: SlackTriageKind | null = BUG.test(m.text) ? 'bug' : FEATURE.test(m.text) ? 'feature' : m.addressed.length && ASK.test(m.text) ? 'ask' : null;
    if (kind) out.push({ kind, ref: m.ref, refs: [m.ref], summary: clip(m.text, 140) });
    if (out.length >= MAX_FACTS) break;
  }
  return out;
}

/** An item with what only the server keeps: the messages it covers (for marks and for "Work on it"). */
export interface Triaged extends SlackTriageItem {
  refs: string[];
  /** Its messages, oldest first, for the Workspace agent: never served to the apps. */
  sources: { who: string; text: string; at: number; permalink: string | null }[];
}

/**
 * Drafts → items: who, where, when and the permalink from Slack's data; an `ask` that no addressed message backs, a
 * draft about the user's own message, and refs the messages don't have are dropped; drafts sharing a message are
 * merged (the first one's words win); newest first, at most `MAX_ITEMS`.
 */
export function buildItems(drafts: TriageDraft[], messages: Candidate[]): Triaged[] {
  const byRef = new Map(messages.filter((m) => !m.mine).map((m) => [m.ref, m]));
  const merged: TriageDraft[] = [];
  for (const d of drafts) {
    const refs = d.refs.filter((r) => byRef.has(r));
    if (!byRef.has(d.ref)) continue;
    const draft = { ...d, refs: refs.includes(d.ref) ? refs : [d.ref, ...refs] };
    // Dedupe: an earlier item sharing any message takes this one in.
    const same = merged.filter((x) => x.refs.some((r) => draft.refs.includes(r)));
    if (!same.length) {
      merged.push(draft);
      continue;
    }
    const keep = same[0]!;
    keep.refs = [...new Set([...keep.refs, ...draft.refs, ...same.slice(1).flatMap((x) => x.refs)])];
    for (const x of same.slice(1)) merged.splice(merged.indexOf(x), 1);
  }
  const items: Triaged[] = [];
  for (const d of merged) {
    const msgs = d.refs.map((r) => byRef.get(r)!).sort((a, b) => a.at - b.at);
    const addressed = [...new Set(msgs.flatMap((m) => m.addressed))];
    if (d.kind === 'ask' && !addressed.length) continue;
    const main = byRef.get(d.ref)!;
    items.push({
      id: msgs[0]!.ref,
      kind: d.kind,
      summary: d.summary,
      who: main.who,
      channel: main.channel,
      channelKind: main.channelKind,
      at: main.at,
      permalink: main.permalink,
      messages: msgs.length,
      addressed,
      work: null,
      refs: msgs.map((m) => m.ref),
      sources: msgs.map((m) => ({ who: m.who, text: m.text, at: m.at, permalink: m.permalink })),
    });
  }
  return items.sort((a, b) => b.at - a.at).slice(0, MAX_ITEMS);
}

/** What the triage depends on: every message's ref, text and flags. */
export function fingerprint(messages: Candidate[], context: Candidate[]): string {
  const key = JSON.stringify([...messages, ...context].map((m) => [m.ref, m.text, m.addressed]));
  return createHash('sha1').update(key).digest('hex').slice(0, 16);
}

// ---- Handing an item to the Workspace agent -------------------------------------------------

const KIND_LABEL: Record<SlackTriageKind, string> = { bug: 'bug report', feature: 'feature request', ask: 'ask for you' };

/** The ledger request's text: `Slack bug report from Maya: Share links 404 on staging`. */
export function requestText(item: Triaged): string {
  return `Slack ${KIND_LABEL[item.kind]} from ${item.who}: ${item.summary}`;
}

/**
 * The new request the Workspace agent gets for "Work on it" (sent as a `[shephrd]` turn, so both chats fold it into
 * a chip): what it is, who asked, where, the permalink and the Slack text (redacted), and the request id to pass on.
 */
export function workPrompt(item: Triaged, requestId: string, timeZone: string = localTimeZone()): string {
  const when = new Intl.DateTimeFormat('en-US', { timeZone, dateStyle: 'medium', timeStyle: 'short' }).format(new Date(item.at));
  const quoted = item.sources.map((s) => `> ${s.who}: ${clip(s.text, 1500).replace(/\n/g, '\n> ')}`).join('\n');
  return redact(
    `New request from the Overview's Slack card: a ${KIND_LABEL[item.kind]} from ${item.who} in ${item.channel}. ` +
      `Treat it as a request the user gave you: classify it and start a Session as usual (or answer it, if it only needs an answer), ` +
      `passing requestId ${requestId} so the ledger links it.\n\n` +
      `Summary: ${item.summary}\nWho asked: ${item.who}\nWhere: ${item.channel} (${item.channelKind}), ${when}\n` +
      `Slack link: ${item.permalink ?? '(none)'}\n\nWhat they wrote (oldest first):\n${quoted}`,
  );
}

// ---- Marks: dismissed, and worked on -----------------------------------------------------------

export interface TriageMark {
  /** The item's id when it was marked. */
  id: string;
  /** Every message it covered then. */
  refs: string[];
  dismissedAt: number | null;
  work: { workspaceId: string; requestId: string; at: number } | null;
}

/** Where marks are kept (SQLite in production, `triage-store.ts`; a Map in tests). */
export interface TriageMarks {
  list(): TriageMark[];
  save(mark: TriageMark): void;
}

/** The mark an item carries: one with its id, else one that shares a message with it. */
export function markOf(item: { id: string; refs: string[] }, marks: TriageMark[]): TriageMark | null {
  return marks.find((m) => m.id === item.id) ?? marks.find((m) => m.refs.some((r) => item.refs.includes(r))) ?? null;
}

/** The live state of a request "Work on it" opened. */
export type RequestLookup = (requestId: string) => Pick<SlackTriageWork, 'status' | 'orchestratorId' | 'paneId' | 'sessionLabel'> | null;

// ---- The cache ------------------------------------------------------------------------------

export interface SlackDeps {
  /** Composio is set up (an API key). */
  configured: () => boolean;
  /** An ACTIVE Slack connection (`Composio.isConnected('slack')`). */
  connected: () => Promise<boolean>;
  /** Runs one Composio tool; only `READ_TOOLS` are ever passed. */
  execute: <T>(slug: string, args: Record<string, unknown>) => Promise<T>;
  triage: Triager;
  marks: TriageMarks;
  request?: RequestLookup;
  /** The list changed (the SSE `slack-summary` event). */
  emit?: (s: SlackSummary) => void;
  now?: () => number;
  timeZone?: () => string;
}

/** The cached read: the list with the server-only fields. */
type Cached = Omit<SlackSummary, 'items'> & { items: Triaged[] };

export class SlackSummaries {
  private deps: SlackDeps;
  private last: Cached | null = null;
  private lastAttempt = 0;
  private me: SlackIdentity | null = null;
  private drafts: { fp: string; drafts: TriageDraft[] | null } | null = null;
  private inflight: Promise<SlackSummary> | null = null;
  private timer: NodeJS.Timeout | null = null;
  /** Composio calls made (tests). */
  calls = 0;

  constructor(deps: SlackDeps) {
    this.deps = deps;
  }

  private now() {
    return this.deps.now?.() ?? Date.now();
  }

  private tz() {
    return this.deps.timeZone?.() ?? localTimeZone();
  }

  private async run<T>(slug: string, args: Record<string, unknown>): Promise<T> {
    if (!READ_TOOLS.has(slug)) throw new Error(`${slug} is not a read tool`);
    this.calls++;
    return this.deps.execute<T>(slug, args);
  }

  private base(state: SlackSummary['state'], extra: Partial<Cached> = {}): Cached {
    return { state, windowStart: windowStart(this.now(), this.tz()), generatedAt: null, refreshing: false, source: 'model', items: [], error: null, team: null, ...extra };
  }

  /** One item as the apps see it: its mark applied (`work` with the request's live state), server-only fields dropped. */
  private serve(item: Triaged, mark: TriageMark | null): SlackTriageItem {
    const { refs: _r, sources: _s, ...wire } = item;
    if (!mark?.work) return wire;
    const live = this.deps.request?.(mark.work.requestId);
    return {
      ...wire,
      work: { ...mark.work, status: live?.status ?? 'open', orchestratorId: live?.orchestratorId ?? null, paneId: live?.paneId ?? null, sessionLabel: live?.sessionLabel ?? null },
    };
  }

  /** What's cached, with the current window, marks applied and dismissed items left out (no Slack call). */
  current(): SlackSummary {
    const s = this.last ?? this.base(this.deps.configured() ? 'ready' : 'no-composio');
    const marks = this.deps.marks.list();
    const items: SlackTriageItem[] = [];
    for (const it of s.items) {
      const mark = markOf(it, marks);
      if (mark?.dismissedAt) continue;
      items.push(this.serve(it, mark));
    }
    return redactDeep({ ...s, items, refreshing: !!this.inflight });
  }

  /** An item of the cached list, with what only the server keeps (for "Work on it"). Dismissed ones too. */
  item(id: string): Triaged | null {
    return this.last?.items.find((i) => i.id === id) ?? null;
  }

  /** Dismiss: hidden for good (it and any later item sharing one of its messages). Null for an unknown id. */
  dismiss(id: string): SlackSummary | null {
    const it = this.item(id);
    if (!it) return null;
    const prev = markOf(it, this.deps.marks.list());
    this.deps.marks.save({ id: it.id, refs: [...new Set([...(prev?.refs ?? []), ...it.refs])], dismissedAt: this.now(), work: prev?.work ?? null });
    return this.changed();
  }

  /** "Work on it" went out: the item now carries its request. */
  worked(id: string, workspaceId: string, requestId: string): SlackSummary | null {
    const it = this.item(id);
    if (!it) return null;
    const prev = markOf(it, this.deps.marks.list());
    this.deps.marks.save({ id: it.id, refs: [...new Set([...(prev?.refs ?? []), ...it.refs])], dismissedAt: null, work: { workspaceId, requestId, at: this.now() } });
    return this.changed();
  }

  /** Whether some served item carries this request (its status changed: push the list again). */
  carries(requestId: string): boolean {
    return this.deps.marks.list().some((m) => m.work?.requestId === requestId);
  }

  /** Pushes the list as it is now (SSE `slack-summary`) and returns it. */
  changed(): SlackSummary {
    const s = this.current();
    this.deps.emit?.(s);
    return s;
  }

  /** Whether the cache is old enough for the scheduled refresh (or for a GET to start one). */
  stale(): boolean {
    return !this.last?.generatedAt || this.now() - this.last.generatedAt >= REFRESH_MS || this.last.state !== 'ready';
  }

  /**
   * Reads Slack again unless one ran within `MIN_GAP_MS` (then the cache is returned as is). One at a time: a second
   * call joins the first.
   */
  refresh(): Promise<SlackSummary> {
    if (this.inflight) return this.inflight;
    if (this.last && this.now() - this.lastAttempt < MIN_GAP_MS) return Promise.resolve(this.current());
    this.lastAttempt = this.now();
    this.inflight = this.read()
      .then((s) => (this.last = s))
      .catch((err: Error) => {
        // Never message content: Composio's status line only.
        console.error('[slack-summary] refresh failed:', redact(err.message).slice(0, 200));
        return (this.last = { ...(this.last ?? this.base('error')), state: 'error', error: redact(err.message).slice(0, 200) });
      })
      .finally(() => {
        this.inflight = null;
        this.deps.emit?.(this.current());
      })
      .then(() => this.current());
    this.deps.emit?.(this.current());
    return this.inflight;
  }

  /** Who the user is: their id and handle, then their names from their Slack profile (best effort). */
  private async identity(): Promise<SlackIdentity> {
    const a = await this.run<{ user_id?: string; user?: string; team?: string }>('SLACK_TEST_AUTH', {});
    if (!a.user_id) throw new Error('Slack did not say who the user is');
    const me: SlackIdentity = { userId: a.user_id, name: a.user ?? null, team: a.team ?? null };
    try {
      const u = await this.run<{ user?: Parameters<typeof namesOf>[0] }>('SLACK_RETRIEVE_DETAILED_USER_INFORMATION', { user: a.user_id });
      me.names = namesOf(u.user, me.name);
    } catch {
      me.names = namesOf(null, me.name); // no users:read scope: the handle alone
    }
    return me;
  }

  private async read(): Promise<Cached> {
    const now = this.now();
    if (!this.deps.configured()) return this.base('no-composio');
    if (!(await this.deps.connected())) {
      this.me = null;
      return this.base('not-connected');
    }
    if (!this.me) this.me = await this.identity();
    const tz = this.tz();
    const start = windowStart(now, tz);
    const matches: SlackMatch[] = [];
    for (let page = 1; page <= MAX_PAGES; page++) {
      const r = await this.run<SlackSearchPage>('SLACK_SEARCH_MESSAGES', { query: searchQuery(start, tz), sort: 'timestamp', sort_dir: 'desc', count: PAGE_SIZE, page });
      const got = r.messages?.matches ?? [];
      matches.push(...got);
      const oldest = got.at(-1)?.ts;
      const pages = r.messages?.paging?.pages ?? 1;
      if (!got.length || page >= pages || (oldest && tsMs(oldest) < start)) break;
    }
    const { candidates: msgs, context } = candidates(matches, this.me, start);
    const fp = fingerprint(msgs, context);
    if (!msgs.length) this.drafts = { fp, drafts: [] };
    else if (this.drafts?.fp !== fp || !this.drafts.drafts) this.drafts = { fp, drafts: await this.deps.triage(msgs, context, this.me).catch(() => null) };
    const drafts = this.drafts.drafts;
    const items = buildItems(drafts ?? factsTriage(msgs), msgs);
    return { state: 'ready', windowStart: start, generatedAt: now, refreshing: false, source: drafts ? 'model' : 'facts', items, error: null, team: this.me.team };
  }

  /** The scheduled refresh: every `REFRESH_MS` while Slack is connected (a not-connected check is one cheap call). */
  start() {
    if (this.timer) return;
    const tick = () => {
      if (this.deps.configured() && this.stale()) void this.refresh();
    };
    this.timer = setInterval(tick, REFRESH_MS);
    this.timer.unref();
    setTimeout(tick, 20_000).unref();
  }

  stop() {
    if (this.timer) clearInterval(this.timer);
    this.timer = null;
  }
}
