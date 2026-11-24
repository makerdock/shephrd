import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import type { ChatMessage, ToolCall } from '@shephrd/shared';
import { config } from '../config.ts';
import { withRich } from '../rich-ui/attach.ts';
import { withReply } from './reply.ts';
import { toolDetail, trimOutput } from './tool-detail.ts';

/**
 * Reads Devin CLI sessions straight from Devin's own SQLite (`~/.local/share/devin/cli/sessions.db`, read-only), behind
 * the same `refresh()` / `messages` shape as the other trackers (`claude.ts`, `opencode.ts`, `codex.ts`).
 *
 * Devin keeps each session as a forest of `message_nodes` (`session_id`, `node_id`, `parent_node_id`, `chat_message`
 * JSON `{message_id, role, content, tool_calls?, tool_call_id?, metadata.is_user_input}`). Subagents and the
 * compaction summarizer write their own branches into the same session, so only the **main chain** is the agent's
 * conversation: from `sessions.main_chain_id` (its leaf) up through `parent_node_id`. A compaction starts a new chain
 * whose summary node's `metadata.summarized_from` is the old chain's leaf, so the walk continues there, older first;
 * nodes copied across a compaction keep their `message_id` and are shown once.
 *
 * Shown: user messages the user typed (`is_user_input`), assistant text and tool calls (results matched by
 * `tool_call_id`). System prompts, injected reminders and summaries are dropped.
 *
 * The session is herdr's `agent_session` id when it reports one (herdr's Devin integration), else the newest visible
 * session whose `working_directory` is the pane's cwd (a Session's worktree is its own). Devin also writes an ATIF
 * export to `transcripts/<session>.json`, but only now and then, so the database is the live source.
 */

const dataDir = () => process.env.DEVIN_DATA_DIR ?? path.join(os.homedir(), '.local', 'share', 'devin', 'cli');

let db: DatabaseSync | null = null;
let dbFile = '';
let dbAt = 0;

/** The database, opened read-only once (re-tried at most once a minute while it doesn't exist). */
function open(): DatabaseSync | null {
  const file = path.join(dataDir(), 'sessions.db');
  if (db && dbFile === file) return db;
  if (Date.now() - dbAt < 60_000 && dbFile === file) return null;
  dbAt = Date.now();
  dbFile = file;
  if (!fs.existsSync(file)) return null;
  try {
    db = new DatabaseSync(file, { readOnly: true });
    return db;
  } catch (err) {
    console.error(`[devin] can't open ${file}:`, (err as Error).message);
    return null;
  }
}

/** For tests: forget the open database (its path comes from `DEVIN_DATA_DIR`). */
export function resetDevinDb() {
  db?.close();
  db = null;
  dbFile = '';
  dbAt = 0;
}

export interface DevinSession {
  id: string;
  cwd: string;
  leaf: number | null;
  lastActivityAt: number;
}

/** The session behind a pane: by id when herdr knows it, else the newest visible one in the pane's cwd. */
export function locateDevinSession(sessionId: string | null, cwd: string): DevinSession | null {
  const d = open();
  if (!d) return null;
  try {
    const row = (sessionId
      ? d.prepare('SELECT id, working_directory, main_chain_id, last_activity_at FROM sessions WHERE id = ?').get(sessionId)
      : d.prepare('SELECT id, working_directory, main_chain_id, last_activity_at FROM sessions WHERE working_directory = ? AND hidden = 0 ORDER BY last_activity_at DESC LIMIT 1').get(cwd)) as
      | { id: string; working_directory: string; main_chain_id: number | null; last_activity_at: number }
      | undefined;
    return row ? { id: row.id, cwd: row.working_directory, leaf: row.main_chain_id, lastActivityAt: row.last_activity_at } : null;
  } catch (err) {
    console.error('[devin] session lookup failed:', (err as Error).message);
    return null;
  }
}

interface Node {
  node: number;
  parent: number | null;
  summarizedFrom: number | null;
}

/**
 * The main chain's node ids, oldest first: leaf → root through parents, then on through each compaction's
 * `summarized_from` into the chain before it. Pure, for tests.
 */
export function mainChain(nodes: Map<number, Node>, leaf: number): number[] {
  const segments: number[][] = [];
  const visited = new Set<number>();
  let next: number | null = leaf;
  while (next !== null && !visited.has(next)) {
    const seg: number[] = [];
    let from: number | null = null;
    let cur: number | null = next;
    while (cur !== null && !visited.has(cur)) {
      const n = nodes.get(cur);
      if (!n) break;
      visited.add(cur);
      seg.push(cur);
      if (n.summarizedFrom !== null && from === null) from = n.summarizedFrom;
      cur = n.parent;
    }
    segments.push(seg.reverse());
    next = from;
  }
  return segments.reverse().flat();
}

const truncate = (s: string, n: number) => (s.length > n ? `${s.slice(0, n - 1)}…` : s);
const PR_URL = /https:\/\/github\.com\/[\w.-]+\/[\w.-]+\/pull\/\d+/;
const str = (v: unknown) => (typeof v === 'string' ? v : '');

interface DevinMessage {
  message_id?: string;
  role?: string;
  content?: unknown;
  tool_calls?: { id?: string; name?: string; arguments?: unknown }[];
  tool_call_id?: string;
  metadata?: { is_user_input?: boolean | null; created_at?: string };
}

function contentText(content: unknown): string {
  if (typeof content === 'string') return content;
  if (Array.isArray(content)) return content.map((c) => (c && typeof c === 'object' && 'text' in c ? String((c as { text: unknown }).text) : '')).join('\n');
  return '';
}

function devinTool(call: { id?: string; name?: string; arguments?: unknown }): ToolCall {
  const name = call.name ?? 'tool';
  const input = (call.arguments && typeof call.arguments === 'object' ? call.arguments : {}) as Record<string, unknown>;
  const pick = (k: string) => str(input[k]);
  const hint =
    pick('description') ||
    pick('title') ||
    pick('command') ||
    (pick('file_path') && path.basename(pick('file_path'))) ||
    pick('pattern') ||
    pick('skill') ||
    (name === 'mcp_call_tool' ? `${pick('server_name')}: ${pick('tool_name')}` : '') ||
    pick('url') ||
    pick('query');
  const out: ToolCall = { name: name === 'mcp_call_tool' ? `mcp__${pick('server_name')}__${pick('tool_name')}` : name, hint: truncate(hint.replace(/\s+/g, ' ').trim(), 90), state: 'pending' };
  if (call.id) out.id = call.id;
  const detail = toolDetail(name, input);
  if (detail) out.detail = detail;
  return out;
}

/** Build the chat from the main chain's messages (oldest first). Pure, for tests. */
export function devinChat(rows: { node: number; ts: number; msg: DevinMessage }[]): ChatMessage[] {
  const out: ChatMessage[] = [];
  const shown = new Set<string>();
  const calls = new Map<string, ToolCall>();
  for (const { node, ts, msg } of rows) {
    const key = msg.message_id ?? `n${node}`;
    if (shown.has(key)) continue;
    shown.add(key);
    const at = msg.metadata?.created_at ? Date.parse(msg.metadata.created_at) || ts : ts;
    if (msg.role === 'user') {
      if (msg.metadata?.is_user_input !== true) continue;
      const text = contentText(msg.content).trim();
      if (!text) continue;
      out.push(withRich(withReply({ id: `dv:${key}`, role: 'user', text, ts: at }), { streaming: false }));
    } else if (msg.role === 'assistant') {
      const text = contentText(msg.content).trim();
      const tools = (msg.tool_calls ?? []).map(devinTool);
      if (!text && !tools.length) continue;
      for (const t of tools) if (t.id) calls.set(t.id, t);
      const m: ChatMessage = { id: `dv:${key}`, role: text ? 'assistant' : 'tool', text, ts: at };
      if (tools.length) m.tools = tools;
      const pr = text.match(PR_URL);
      if (pr) m.prUrl = pr[0];
      out.push(text ? withRich(m, { streaming: false }) : m);
    } else if (msg.role === 'tool' && msg.tool_call_id) {
      const call = calls.get(msg.tool_call_id);
      if (!call) continue;
      const result = contentText(msg.content);
      call.state = /^(Error|error:)|Exit code: [1-9]/m.test(result.slice(-400)) ? 'error' : 'ok';
      if (call.detail?.kind === 'shell' && result) call.detail.output = trimOutput(result);
    }
  }
  return out;
}

export class DevinTracker {
  readonly sessionId: string;
  /** The database file, so callers can stat it like a Claude JSONL. */
  readonly file: string;
  messages: ChatMessage[] = [];
  lastWriteAt = 0;
  private nodes = new Map<number, Node>();
  private parsed = new Map<number, { ts: number; msg: DevinMessage }>();
  private lastLeaf: number | null = null;
  private lastActivity = -1;
  private maxNode = -1;
  private seen = new Map<string, string>();

  constructor(session: DevinSession) {
    this.sessionId = session.id;
    this.file = path.join(dataDir(), 'sessions.db');
    // The database file is every session's, so its mtime says nothing about this one: start from the session's own.
    this.lastWriteAt = session.lastActivityAt * 1000;
  }

  /** Re-read the session when it moved (new nodes, a new leaf) and return what was added or changed. */
  async refresh(): Promise<ChatMessage[]> {
    const d = open();
    if (!d) return [];
    let next: ChatMessage[];
    try {
      const s = d.prepare('SELECT main_chain_id, last_activity_at FROM sessions WHERE id = ?').get(this.sessionId) as { main_chain_id: number | null; last_activity_at: number } | undefined;
      if (!s || s.main_chain_id === null) return [];
      const maxNode = (d.prepare('SELECT MAX(node_id) AS m FROM message_nodes WHERE session_id = ?').get(this.sessionId) as { m: number | null }).m ?? -1;
      const known = this.maxNode;
      if (s.main_chain_id === this.lastLeaf && s.last_activity_at === this.lastActivity && maxNode === known) return [];
      // New nodes' links (light columns only).
      const fresh = d
        .prepare(`SELECT node_id, parent_node_id, json_extract(metadata, '$.summarized_from') AS sf FROM message_nodes WHERE session_id = ? AND node_id > ?`)
        .all(this.sessionId, known) as { node_id: number; parent_node_id: number | null; sf: number | null }[];
      for (const r of fresh) {
        this.nodes.set(r.node_id, { node: r.node_id, parent: r.parent_node_id, summarizedFrom: typeof r.sf === 'number' ? r.sf : null });
        if (r.node_id > this.maxNode) this.maxNode = r.node_id;
      }
      const chain = mainChain(this.nodes, s.main_chain_id);
      // Bodies for nodes not parsed yet, and the last two again (a streaming message is rewritten in place).
      const want = chain.filter((n, i) => !this.parsed.has(n) || i >= chain.length - 2);
      const get = d.prepare('SELECT chat_message, created_at FROM message_nodes WHERE session_id = ? AND node_id = ?');
      for (const n of want) {
        const row = get.get(this.sessionId, n) as { chat_message: string; created_at: number } | undefined;
        if (!row) continue;
        try {
          this.parsed.set(n, { ts: row.created_at * 1000, msg: JSON.parse(row.chat_message) as DevinMessage });
        } catch {
          // A row caught mid-write: read again next time.
        }
      }
      this.lastLeaf = s.main_chain_id;
      this.lastActivity = s.last_activity_at;
      next = devinChat(chain.filter((n) => this.parsed.has(n)).map((n) => ({ node: n, ...this.parsed.get(n)! })));
    } catch (err) {
      console.error('[devin] read failed:', (err as Error).message);
      return [];
    }
    if (next.length > config.maxMessagesPerSession) next = next.slice(-config.maxMessagesPerSession);
    const changed: ChatMessage[] = [];
    const seen = new Map<string, string>();
    for (const m of next) {
      const sig = `${m.text.length}:${m.ts}:${m.tools?.map((t) => t.state ?? '').join(',') ?? ''}`;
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
}

const trackers = new Map<string, DevinTracker>();

/** The tracker for a Devin pane, keyed by pane (`/new` starts another session in it). */
export function getDevinTracker(paneId: string, sessionId: string | null, cwd: string): DevinTracker | null {
  const existing = trackers.get(paneId);
  if (existing && sessionId && existing.sessionId === sessionId) return existing;
  const session = locateDevinSession(sessionId, cwd);
  if (!session) return null;
  if (existing && existing.sessionId === session.id) return existing;
  const t = new DevinTracker(session);
  trackers.set(paneId, t);
  return t;
}

export function dropDevinTracker(paneId: string) {
  trackers.delete(paneId);
}

export function devinPanes(): Iterable<string> {
  return trackers.keys();
}
