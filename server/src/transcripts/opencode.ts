import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import type { ChatMessage, ToolCall } from '@shephrd/shared';
import { config } from '../config.ts';
import { withRich } from '../rich-ui/attach.ts';
import { withReply } from './reply.ts';
import { withNotice } from './notice.ts';
import { toolDetail, trimOutput } from './tool-detail.ts';

/**
 * Reads OpenCode session transcripts straight from OpenCode's own SQLite files (read-only), behind the same
 * `refresh()` / `messages` shape as the Claude Code tracker (`claude.ts`).
 *
 * OpenCode has shipped two layouts, and a machine can hold both:
 * - **legacy**: tables `session` / `message` / `part` (`opencode-local.db`, older `opencode.db`). A message row's
 *   `data.role` is `user` or `assistant`; its parts are `{type: 'text' | 'reasoning' | 'tool' | 'step-*', …}`.
 * - **v2**: tables `session_v2` / `session_message` / `session_part` (current `opencode.db`). `session_message.type` is
 *   the role; user text is `data.text`, assistant content is `data.content[]` and/or its `session_part` rows.
 *
 * herdr reports an OpenCode agent's session id when the integration knows it (`ses_…`). When it doesn't, the session is
 * the newest one whose directory is the pane's cwd.
 */

const dataDir = process.env.OPENCODE_DATA_DIR ?? path.join(os.homedir(), '.local', 'share', 'opencode');
const DB_FILES = ['opencode.db', 'opencode-local.db'];

type Layout = 'legacy' | 'v2';
interface Source {
  file: string;
  db: DatabaseSync;
  layouts: Set<Layout>;
}

let sources: Source[] | null = null;
let sourcesAt = 0;

/** Open every OpenCode database read-only, at most once a minute (a new file appears after an OpenCode upgrade). */
function openSources(): Source[] {
  if (sources && Date.now() - sourcesAt < 60_000) return sources;
  for (const s of sources ?? []) s.db.close();
  sources = [];
  sourcesAt = Date.now();
  for (const name of DB_FILES) {
    const file = path.join(dataDir, name);
    if (!fs.existsSync(file)) continue;
    try {
      const db = new DatabaseSync(file, { readOnly: true });
      const tables = new Set((db.prepare(`SELECT name FROM sqlite_master WHERE type = 'table'`).all() as { name: string }[]).map((t) => t.name));
      const layouts = new Set<Layout>();
      if (tables.has('session') && tables.has('message') && tables.has('part')) layouts.add('legacy');
      if (tables.has('session_v2') && tables.has('session_message')) layouts.add('v2');
      if (layouts.size) sources.push({ file, db, layouts });
      else db.close();
    } catch (err) {
      console.error(`[opencode] can't open ${file}:`, (err as Error).message);
    }
  }
  return sources;
}

interface Located {
  sessionId: string;
  source: Source;
  layout: Layout;
  updatedAt: number;
}

/** The session behind a pane: by id when herdr knows it, else the newest session in the pane's cwd. */
export function locateOpencodeSession(sessionId: string | null, cwd: string): Located | null {
  let best: Located | null = null;
  for (const source of openSources()) {
    for (const layout of source.layouts) {
      const table = layout === 'v2' ? 'session_v2' : 'session';
      try {
        const row = (sessionId
          ? source.db.prepare(`SELECT id, time_updated FROM ${table} WHERE id = ?`).get(sessionId)
          : source.db.prepare(`SELECT id, time_updated FROM ${table} WHERE directory = ? ORDER BY time_updated DESC LIMIT 1`).get(cwd)) as
          | { id: string; time_updated: number }
          | undefined;
        if (row && (!best || row.time_updated > best.updatedAt)) best = { sessionId: row.id, source, layout, updatedAt: row.time_updated };
      } catch {
        // A table from an OpenCode version with different columns: skip it.
      }
    }
  }
  return best;
}

const truncate = (s: string, n: number) => (s.length > n ? `${s.slice(0, n - 1)}…` : s);
const PR_URL = /https:\/\/github\.com\/[\w.-]+\/[\w.-]+\/pull\/\d+/;

function toolCall(part: Record<string, unknown>): ToolCall {
  const state = (part.state ?? {}) as Record<string, unknown>;
  const input = (state.input ?? part.input ?? {}) as Record<string, unknown>;
  const pick = (k: string) => (typeof input[k] === 'string' ? (input[k] as string) : '');
  const hint =
    (typeof state.title === 'string' && state.title) ||
    pick('description') ||
    pick('command') ||
    (pick('filePath') && path.basename(pick('filePath'))) ||
    pick('pattern') ||
    pick('url') ||
    pick('prompt');
  const name = String(part.tool ?? part.name ?? 'tool');
  const call: ToolCall = { name, hint: truncate(hint.replace(/\s+/g, ' ').trim(), 90) };
  if (typeof part.callID === 'string') call.id = part.callID;
  const status = state.status;
  call.state = status === 'completed' ? 'ok' : status === 'error' ? 'error' : 'pending';
  const detail = toolDetail(name, input);
  if (detail) {
    if (detail.kind === 'shell' && typeof state.output === 'string') detail.output = trimOutput(state.output);
    call.detail = detail;
  }
  return call;
}

/**
 * Whether an assistant message may still be arriving: OpenCode rewrites a text part in place as it streams and sets
 * `data.time.completed` (both layouts) when the message is done. No `time` at all is treated as finished.
 */
function inFlight(data: { time?: { completed?: unknown }; error?: unknown }): boolean {
  return typeof data.time === 'object' && data.time !== null && data.time.completed == null && !data.error;
}

/** Turn one message and its parts into a ChatMessage, or null when nothing in it is worth showing. */
function toChat(id: string, role: 'user' | 'assistant', ts: number, parts: Record<string, unknown>[], fallbackText = '', streaming = false): ChatMessage | null {
  const texts: string[] = [];
  const tools: ToolCall[] = [];
  for (const p of parts) {
    if (p.type === 'text' && typeof p.text === 'string' && !p.synthetic) texts.push(p.text);
    else if (p.type === 'tool' || p.type === 'tool-call') tools.push(toolCall(p));
    // reasoning, step-start/finish, snapshots and patches are dropped, like Claude's thinking blocks.
  }
  const text = (texts.join('\n\n') || fallbackText).trim();
  if (!text && !tools.length) return null;
  const msg: ChatMessage = { id: `oc:${id}`, role: text ? role : 'tool', text, ts };
  if (tools.length) msg.tools = tools;
  const pr = text.match(PR_URL);
  if (pr) msg.prUrl = pr[0];
  return withNotice(withRich(withReply(msg), { streaming }));
}

export class OpencodeTracker {
  readonly sessionId: string;
  /** The database file, so callers can stat it like a Claude JSONL. */
  readonly file: string;
  messages: ChatMessage[] = [];
  lastWriteAt = 0;
  private located: Located;
  private seen = new Map<string, string>();

  constructor(located: Located) {
    this.located = located;
    this.sessionId = located.sessionId;
    this.file = located.source.file;
  }

  /** Re-read the session (it is small and OpenCode rewrites parts in place) and return what was added or changed. */
  async refresh(): Promise<ChatMessage[]> {
    let next: ChatMessage[];
    try {
      next = this.located.layout === 'v2' ? this.readV2() : this.readLegacy();
    } catch (err) {
      console.error('[opencode] read failed:', (err as Error).message);
      return [];
    }
    if (next.length > config.maxMessagesPerSession) next = next.slice(-config.maxMessagesPerSession);
    const changed: ChatMessage[] = [];
    const seen = new Map<string, string>();
    for (const m of next) {
      const sig = `${m.text.length}:${m.ts}:${m.tools?.map((t) => t.state ?? '').join(',') ?? ''}:${m.rich?.some((s) => s.kind === 'pending') ? 'p' : ''}`;
      seen.set(m.id, sig);
      if (this.seen.get(m.id) !== sig) changed.push(m);
    }
    this.seen = seen;
    this.messages = next;
    if (changed.length) this.lastWriteAt = Math.max(this.lastWriteAt, ...changed.map((m) => m.ts));
    return changed;
  }

  lastAssistantText(): string | null {
    for (let i = this.messages.length - 1; i >= 0; i--) if (this.messages[i]!.role === 'assistant') return this.messages[i]!.text;
    return null;
  }

  lastUserText(): string | null {
    for (let i = this.messages.length - 1; i >= 0; i--) if (this.messages[i]!.role === 'user') return this.messages[i]!.text;
    return null;
  }

  private readLegacy(): ChatMessage[] {
    const { db } = this.located.source;
    const msgs = db.prepare(`SELECT id, time_created, data FROM message WHERE session_id = ? ORDER BY time_created, id`).all(this.sessionId) as {
      id: string;
      time_created: number;
      data: string;
    }[];
    const parts = db.prepare(`SELECT message_id, data FROM part WHERE session_id = ? ORDER BY message_id, id`).all(this.sessionId) as { message_id: string; data: string }[];
    const byMsg = new Map<string, Record<string, unknown>[]>();
    for (const p of parts) {
      const list = byMsg.get(p.message_id) ?? [];
      list.push(JSON.parse(p.data));
      byMsg.set(p.message_id, list);
    }
    const out: ChatMessage[] = [];
    for (const m of msgs) {
      const data = JSON.parse(m.data) as { role?: string; time?: { completed?: unknown }; error?: unknown };
      const role = data.role === 'user' ? 'user' : 'assistant';
      const chat = toChat(m.id, role, m.time_created, byMsg.get(m.id) ?? [], '', role === 'assistant' && inFlight(data));
      if (chat) out.push(chat);
    }
    return out;
  }

  private readV2(): ChatMessage[] {
    const { db } = this.located.source;
    const msgs = db.prepare(`SELECT id, type, time_created, data FROM session_message WHERE session_id = ? ORDER BY seq`).all(this.sessionId) as {
      id: string;
      type: string;
      time_created: number;
      data: string;
    }[];
    let parts: { message_id: string; data: string }[] = [];
    try {
      parts = db.prepare(`SELECT message_id, data FROM session_part WHERE session_id = ? ORDER BY message_id, ordinal`).all(this.sessionId) as typeof parts;
    } catch {
      // No session_part table in this build.
    }
    const byMsg = new Map<string, Record<string, unknown>[]>();
    for (const p of parts) {
      const list = byMsg.get(p.message_id) ?? [];
      list.push(JSON.parse(p.data));
      byMsg.set(p.message_id, list);
    }
    const out: ChatMessage[] = [];
    for (const m of msgs) {
      if (m.type !== 'user' && m.type !== 'assistant') continue;
      const data = JSON.parse(m.data) as { text?: string; content?: Record<string, unknown>[]; error?: { message?: string }; time?: { completed?: unknown } };
      const own = byMsg.get(m.id) ?? [];
      const content = Array.isArray(data.content) ? data.content : [];
      const fallback = data.text ?? (data.error?.message ? `⚠️ ${data.error.message}` : '');
      const chat = toChat(m.id, m.type, m.time_created, [...content, ...own], fallback, m.type === 'assistant' && inFlight(data));
      if (chat) out.push(chat);
    }
    return out;
  }
}

const trackers = new Map<string, OpencodeTracker>();

/** The tracker for an OpenCode pane, keyed by pane (its session can change when the user starts a new one). */
export function getOpencodeTracker(paneId: string, sessionId: string | null, cwd: string): OpencodeTracker | null {
  const located = locateOpencodeSession(sessionId, cwd);
  if (!located) return null;
  const existing = trackers.get(paneId);
  if (existing && existing.sessionId === located.sessionId) return existing;
  const t = new OpencodeTracker(located);
  trackers.set(paneId, t);
  return t;
}

export function dropOpencodeTracker(paneId: string) {
  trackers.delete(paneId);
}

export function opencodePanes(): Iterable<string> {
  return trackers.keys();
}
