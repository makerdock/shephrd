import { createHash } from 'node:crypto';
import type { SlackSummary, SlackSummaryGroup, SlackSummaryItem, SlackSummaryReason } from '@shephrd/shared';
import { redact, redactDeep } from '../redact.ts';

/**
 * The Overview's Slack summary (`GET /api/slack-summary`): what happened in the user's Slack since **whichever is
 * earlier of local midnight today and 12 hours ago** (`windowStart`), grouped by conversation, newest first.
 *
 * - **Reads only.** Slack is reached through Composio with the user's own connection, and only the tools in
 *   `READ_TOOLS` can run: who the user is (`SLACK_TEST_AUTH`, once per connection) and Slack's message search
 *   (`SLACK_SEARCH_MESSAGES`, sorted newest first, 100 a page, at most `MAX_PAGES` pages, stopping at the window's
 *   start). One search covers every channel, DM and group DM the user is in. Nothing is posted, reacted to or marked read.
 * - **What matters** (`pickGroups`): DMs and group DMs, conversations that mention the user, threads they posted in,
 *   and the busiest other channels (`MAX_ACTIVE` of them, at least `ACTIVE_MIN` messages from others). At most
 *   `MAX_GROUPS` conversations, `MAX_PER_GROUP` messages each go to the model. The user's own messages are context, not lines.
 * - **Summary**: one tool-less Haiku turn (`summarizeWithHaiku`, like the standups) writes each conversation's lines
 *   as `{ref, gist}`; who, when and the permalink always come from Slack's data, never the model. A failed or
 *   unreadable answer falls back to the messages' own first lines (`factsOnly`, `source: 'facts'`).
 * - **Order**: groups by their newest message, items by theirs, both newest first (`orderGroups`).
 * - **Caching**: in memory. A scheduled refresh every `REFRESH_MS` (15 min) while Slack is connected, plus the
 *   Refresh button, never more than once per `MIN_GAP_MS`; the model runs again only when the messages changed
 *   (`fingerprint`). Each refresh is ≤ 1 + `MAX_PAGES` Composio calls (Slack's search is Tier 2: 20 a minute).
 * - **Not connected**: `no-composio` (no API key) or `not-connected` (no ACTIVE Slack connection), re-checked at most
 *   every `MIN_GAP_MS`, so the app can offer "Connect Slack".
 * - **Privacy**: message text is never logged; errors carry Composio's status and message only. Text is redacted
 *   (`redact.ts`) before the model reads it and the whole summary again before it is served.
 *
 * Importable without Composio or the Agent SDK (tests): the Slack calls, the connection check and the summariser are
 * injected.
 */

const MINUTE = 60_000;
const HOUR = 60 * MINUTE;
export const REFRESH_MS = 15 * MINUTE;
export const MIN_GAP_MS = MINUTE;
export const MAX_PAGES = 3;
const PAGE_SIZE = 100;
const MAX_GROUPS = 10;
const MAX_ACTIVE = 5;
const ACTIVE_MIN = 2;
const MAX_PER_GROUP = 12;
const MAX_ITEMS = 4;

/** The only Composio tools this module ever runs. */
export const READ_TOOLS = new Set(['SLACK_TEST_AUTH', 'SLACK_SEARCH_MESSAGES']);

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
  name: string | null;
  team: string | null;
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

export interface Conversation {
  id: string;
  channel: string;
  kind: SlackSummaryGroup['kind'];
  reasons: SlackSummaryReason[];
  lastActivityAt: number;
  /** All its messages in the window, newest first (the user's own included). */
  messages: Msg[];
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
function label(c: SlackMatch['channel'], msgs: Msg[], me: SlackIdentity): { channel: string; kind: SlackSummaryGroup['kind'] } {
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

/** Groups the messages by conversation and keeps the ones that matter, newest activity first. */
export function pickGroups(matches: SlackMatch[], me: SlackIdentity, start: number): Conversation[] {
  const msgs = toMessages(matches, me, start);
  const channels = new Map<string, SlackMatch['channel']>();
  for (const m of matches) if (m.channel?.id && !channels.has(m.channel.id)) channels.set(m.channel.id, m.channel);
  // Threads the user is in: they posted in it, or started it.
  const myThreads = new Set<string>();
  for (const m of msgs) if (m.mine) myThreads.add(m.threadTs ?? m.ts);
  const by = new Map<string, Msg[]>();
  for (const m of msgs) (by.get(m.channelId) ?? by.set(m.channelId, []).get(m.channelId)!).push(m);
  const all: (Conversation & { others: number })[] = [];
  for (const [id, list] of by) {
    const c = channels.get(id);
    const { channel, kind } = label(c, list, me);
    const others = list.filter((m) => !m.mine);
    if (!others.length) continue; // only the user's own messages: nothing to tell them
    const reasons: SlackSummaryReason[] = [];
    if (kind !== 'channel') reasons.push('dm');
    if (others.some((m) => m.mention)) reasons.push('mention');
    if (others.some((m) => m.threadTs && myThreads.has(m.threadTs))) reasons.push('thread');
    all.push({ id, channel, kind, reasons, lastActivityAt: list[0]!.at, messages: list, others: others.length });
  }
  const key = all.filter((g) => g.reasons.length);
  const active = all
    .filter((g) => !g.reasons.length && g.others >= ACTIVE_MIN)
    .sort((a, b) => b.others - a.others || b.lastActivityAt - a.lastActivityAt)
    .slice(0, MAX_ACTIVE)
    .map((g) => ({ ...g, reasons: ['active'] as SlackSummaryReason[] }));
  return [...key, ...active]
    .sort((a, b) => b.lastActivityAt - a.lastActivityAt)
    .slice(0, MAX_GROUPS)
    .map(({ others: _o, ...g }) => g);
}

// ---- Words ------------------------------------------------------------------------------------

/** The model's lines for one conversation: `ref` is the newest message the line covers. */
export type GroupWords = Map<string, { ref: string; gist: string }[]>;
/** Conversations → their lines, or null when the model failed (the facts-only lines take over). */
export type Summarizer = (groups: Conversation[], me: SlackIdentity) => Promise<GroupWords | null>;

const clip = (s: string, n: number) => (s.length > n ? `${s.slice(0, n - 1)}…` : s);

/** What the model reads: each conversation with its messages, oldest first, by short refs (`g1`, `m3`). */
export function describeGroups(groups: Conversation[]): { text: string; refs: Map<string, string>; gids: Map<string, string> } {
  const refs = new Map<string, string>();
  const gids = new Map<string, string>();
  let n = 0;
  const text = groups
    .map((g, i) => {
      const gid = `g${i + 1}`;
      gids.set(gid, g.id);
      const lines = g.messages
        .slice(0, MAX_PER_GROUP)
        .reverse()
        .map((m) => {
          const mid = `m${++n}`;
          refs.set(mid, m.ref);
          const flags = [m.mine ? 'the user' : null, m.mention ? 'mentions the user' : null, m.threadTs && m.threadTs !== m.ts ? 'thread reply' : null].filter(Boolean);
          return `${mid} | ${new Date(m.at).toISOString().slice(11, 16)}Z | ${m.who}${flags.length ? ` (${flags.join(', ')})` : ''}: ${clip(m.text, 400)}`;
        });
      return `[${gid}] ${g.kind === 'channel' ? g.channel : `${g.kind === 'dm' ? 'DM with' : 'Group DM with'} ${g.channel}`} — ${g.reasons.join(', ')}\n${lines.join('\n')}`;
    })
    .join('\n\n');
  return { text: redact(text), refs, gids };
}

/** The model's reply (possibly fenced, with words around it) → lines per conversation id. Null when unusable. */
export function readWords(reply: string, refs: Map<string, string>, gids: Map<string, string>): GroupWords | null {
  const m = reply.match(/\{[\s\S]*\}/);
  if (!m) return null;
  let j: unknown;
  try {
    j = JSON.parse(m[0]);
  } catch {
    return null;
  }
  const groups = (j as { groups?: unknown })?.groups;
  if (!Array.isArray(groups)) return null;
  const out: GroupWords = new Map();
  for (const g of groups) {
    const id = gids.get(String((g as { id?: unknown })?.id ?? ''));
    const items = (g as { items?: unknown })?.items;
    if (!id || !Array.isArray(items)) continue;
    const lines: { ref: string; gist: string }[] = [];
    for (const it of items) {
      const ref = refs.get(String((it as { ref?: unknown })?.ref ?? ''));
      const gist = (it as { gist?: unknown })?.gist;
      if (!ref || typeof gist !== 'string' || !gist.trim()) continue;
      lines.push({ ref, gist: clip(gist.replace(/\s+/g, ' ').trim(), 160) });
    }
    if (lines.length) out.set(id, lines.slice(0, MAX_ITEMS));
  }
  return out.size ? out : null;
}

/** The facts-only lines: each conversation's newest messages from others, their own first line. */
export function factsOnly(g: Conversation): { ref: string; gist: string }[] {
  return g.messages
    .filter((m) => !m.mine && m.text)
    .slice(0, MAX_ITEMS - 1)
    .map((m) => ({ ref: m.ref, gist: clip(m.text, 140) }));
}

/** A conversation as the app shows it: lines with who, when and the permalink from Slack's data, newest first. */
export function toGroup(g: Conversation, words: { ref: string; gist: string }[]): SlackSummaryGroup {
  const byRef = new Map(g.messages.map((m) => [m.ref, m]));
  const seen = new Set<string>();
  const items: SlackSummaryItem[] = [];
  for (const w of words) {
    const m = byRef.get(w.ref);
    if (!m || seen.has(m.ref)) continue;
    seen.add(m.ref);
    items.push({ id: m.ref, who: m.who, gist: w.gist, at: m.at, permalink: m.permalink, mention: m.mention });
  }
  return { id: g.id, channel: g.channel, kind: g.kind, reasons: g.reasons, lastActivityAt: g.lastActivityAt, messages: g.messages.length, items };
}

/** Latest first: groups by their newest message, and each group's lines by theirs. */
export function orderGroups(groups: SlackSummaryGroup[]): SlackSummaryGroup[] {
  return groups
    .map((g) => ({ ...g, items: [...g.items].sort((a, b) => b.at - a.at) }))
    .filter((g) => g.items.length)
    .sort((a, b) => b.lastActivityAt - a.lastActivityAt);
}

/** What the words depend on: every picked message's ref and text. */
export function fingerprint(groups: Conversation[]): string {
  const key = JSON.stringify(groups.map((g) => [g.id, g.reasons, g.messages.slice(0, MAX_PER_GROUP).map((m) => [m.ref, m.text])]));
  return createHash('sha1').update(key).digest('hex').slice(0, 16);
}

export function summaryPrompt(described: string): string {
  return (
    `Summarise the user's Slack activity below for a glanceable dashboard. For each conversation, write at most ${MAX_ITEMS} ` +
    `one-line gists of what matters to the user: questions or requests for them, decisions, news, replies in their threads. ` +
    `Merge related messages into one line; skip chatter, greetings and the user's own messages unless they give context. ` +
    `Each gist is under 90 characters, plain words, no names at the start (the author is shown next to it). ` +
    `"ref" is the id of the NEWEST message the line is about. Use ONLY the messages below; never invent anything. ` +
    `Answer ONLY with JSON: {"groups": [{"id": "g1", "items": [{"ref": "m3", "gist": "..."}]}]}.\n\n${described}`
  );
}

// ---- The cache ------------------------------------------------------------------------------

export interface SlackDeps {
  /** Composio is set up (an API key). */
  configured: () => boolean;
  /** An ACTIVE Slack connection (`Composio.isConnected('slack')`). */
  connected: () => Promise<boolean>;
  /** Runs one Composio tool; only `READ_TOOLS` are ever passed. */
  execute: <T>(slug: string, args: Record<string, unknown>) => Promise<T>;
  summarize: Summarizer;
  /** The summary changed (the SSE `slack-summary` event). */
  emit?: (s: SlackSummary) => void;
  now?: () => number;
  timeZone?: () => string;
}

export class SlackSummaries {
  private deps: SlackDeps;
  private last: SlackSummary | null = null;
  private lastAttempt = 0;
  private me: SlackIdentity | null = null;
  private words: { fp: string; words: GroupWords | null } | null = null;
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

  private base(state: SlackSummary['state'], extra: Partial<SlackSummary> = {}): SlackSummary {
    return { state, windowStart: windowStart(this.now(), this.tz()), generatedAt: null, refreshing: false, source: 'model', groups: [], error: null, team: null, ...extra };
  }

  /** What's cached, with the current window (no Slack call). */
  current(): SlackSummary {
    const s = this.last ?? this.base(this.deps.configured() ? 'ready' : 'no-composio');
    return redactDeep({ ...s, refreshing: !!this.inflight });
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

  private async read(): Promise<SlackSummary> {
    const now = this.now();
    if (!this.deps.configured()) return this.base('no-composio');
    if (!(await this.deps.connected())) {
      this.me = null;
      return this.base('not-connected');
    }
    if (!this.me) {
      const a = await this.run<{ user_id?: string; user?: string; team?: string }>('SLACK_TEST_AUTH', {});
      if (!a.user_id) throw new Error('Slack did not say who the user is');
      this.me = { userId: a.user_id, name: a.user ?? null, team: a.team ?? null };
    }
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
    const groups = pickGroups(matches, this.me, start);
    const fp = fingerprint(groups);
    if (!groups.length) this.words = { fp, words: null };
    else if (this.words?.fp !== fp || !this.words.words) this.words = { fp, words: await this.deps.summarize(groups, this.me).catch(() => null) };
    const words = this.words.words;
    const out = orderGroups(groups.map((g) => toGroup(g, words?.get(g.id) ?? factsOnly(g))));
    return { state: 'ready', windowStart: start, generatedAt: now, refreshing: false, source: groups.length && !words ? 'facts' : 'model', groups: out, error: null, team: this.me.team };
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
