import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import type { ChatMessage, ToolCall, ToolDetail } from '@shephrd/shared';
import { config } from '../config.ts';
import { withRich } from '../rich-ui/attach.ts';
import { withReply } from './reply.ts';
import { toolDetail, trimOutput } from './tool-detail.ts';

/**
 * Reads Codex CLI session transcripts ("rollouts"), behind the same `refresh()` / `messages` shape as the Claude Code
 * tracker (`claude.ts`) and the OpenCode one (`opencode.ts`).
 *
 * Codex appends one JSON object per line to `~/.codex/sessions/YYYY/MM/DD/rollout-<ts>-<session id>.jsonl`
 * (`$CODEX_HOME/sessions`). The first line is `session_meta` (`payload.id`, `payload.cwd`, `payload.originator`,
 * `payload.source`). The chat comes from one of two shapes, by Codex version:
 * - **items** (current, 0.15x+): `event_msg` lines with `payload.type: 'item_completed'` and an `item` of type
 *   `UserMessage`, `AgentMessage`, `CommandExecution`, `McpToolCall`, `FileChange`, `ImageView` (`Reasoning`,
 *   `ContextCompaction` and `Extension` are dropped, like Claude's thinking blocks);
 * - **legacy**: `event_msg` `user_message` / `agent_message` for the text and `response_item` `function_call` /
 *   `custom_tool_call` / `local_shell_call` (+ `*_output`) for the tools.
 * Both are parsed as the file grows; a file that has any `item_completed` line is shown from its items only (current
 * files also carry `response_item`s for the same turn, which would show every tool twice).
 *
 * herdr's Codex integration reports the session id (`agent_session`), and the rollout is found by it. Without one, the
 * rollout is the newest interactive one whose `session_meta.cwd` is the pane's cwd (a Session's worktree is its own).
 * Rollouts written for a headless run (acpx, `codex exec`) or a subagent are never bound to a pane by cwd.
 */

const codexHome = () => process.env.CODEX_HOME ?? path.join(os.homedir(), '.codex');
const sessionsDir = () => path.join(codexHome(), 'sessions');

/** How many day folders back a cwd lookup looks (a pane's session is recent). */
const DAYS_BACK = 7;
/** A session_meta line carries Codex's whole base prompt; never read more than this looking for its end. */
const META_MAX = 1024 * 1024;
/** Originators of rollouts no pane is running (the PA's acpx turns, `codex exec`). */
const HEADLESS = new Set(['acpx', 'codex_exec']);

export interface CodexMeta {
  id: string;
  cwd: string;
  originator: string | null;
  /** `'cli'`, `'vscode'`, `'exec'`, or `{subagent: …}`. */
  source: unknown;
}

/** The rollout's `session_meta`, read from its first line (cached by path; the header never changes). */
const metaCache = new Map<string, CodexMeta | null>();
export function readCodexMeta(file: string): CodexMeta | null {
  if (metaCache.has(file)) return metaCache.get(file)!;
  let meta: CodexMeta | null = null;
  let fd: number | null = null;
  try {
    fd = fs.openSync(file, 'r');
    const chunks: Buffer[] = [];
    let total = 0;
    while (total < META_MAX) {
      const buf = Buffer.alloc(64 * 1024);
      const n = fs.readSync(fd, buf, 0, buf.length, total);
      if (n <= 0) break;
      const piece = buf.subarray(0, n);
      const nl = piece.indexOf(0x0a);
      chunks.push(nl >= 0 ? piece.subarray(0, nl) : piece);
      total += n;
      if (nl >= 0) {
        const line = JSON.parse(Buffer.concat(chunks).toString('utf8')) as { type?: string; payload?: Record<string, unknown> };
        const p = line.payload ?? {};
        if (line.type === 'session_meta' && typeof p.cwd === 'string') {
          meta = { id: String(p.id ?? p.session_id ?? ''), cwd: p.cwd, originator: typeof p.originator === 'string' ? p.originator : null, source: p.source };
        }
        break;
      }
    }
  } catch {
    meta = null;
  } finally {
    if (fd !== null) fs.closeSync(fd);
  }
  // Only a complete header is cached: a file caught mid-write is read again next time.
  if (meta) metaCache.set(file, meta);
  return meta;
}

/** Whether a rollout belongs to a pane: not a headless run, not a subagent. */
export function isInteractiveRollout(meta: CodexMeta): boolean {
  if (meta.originator && HEADLESS.has(meta.originator)) return false;
  if (meta.source && typeof meta.source === 'object') return false;
  return meta.source !== 'exec';
}

/** Day folders (`YYYY/MM/DD`), newest first, at most `days` of them. */
function dayDirs(root: string, days: number): string[] {
  const out: string[] = [];
  const desc = (dir: string) => {
    try {
      return fs.readdirSync(dir).filter((n) => /^\d+$/.test(n)).sort().reverse();
    } catch {
      return [];
    }
  };
  for (const y of desc(root)) {
    for (const m of desc(path.join(root, y))) {
      for (const d of desc(path.join(root, y, m))) {
        out.push(path.join(root, y, m, d));
        if (out.length >= days) return out;
      }
    }
  }
  return out;
}

const byIdCache = new Map<string, string>();

/** The rollout for a session: by id when herdr knows it, else the newest interactive rollout in `cwd`. */
export function locateCodexRollout(sessionId: string | null, cwd: string, root = sessionsDir()): string | null {
  if (sessionId) {
    const hit = byIdCache.get(sessionId);
    if (hit && fs.existsSync(hit)) return hit;
    // The id is the file name's tail; a long-running session's file sits in the day it started, so look further back.
    for (const dir of dayDirs(root, 60)) {
      let names: string[] = [];
      try {
        names = fs.readdirSync(dir);
      } catch {
        continue;
      }
      const name = names.find((n) => n.endsWith(`-${sessionId}.jsonl`));
      if (name) {
        const file = path.join(dir, name);
        byIdCache.set(sessionId, file);
        return file;
      }
    }
  }
  if (!cwd) return null;
  let best: { file: string; mtime: number } | null = null;
  for (const dir of dayDirs(root, DAYS_BACK)) {
    let names: string[] = [];
    try {
      names = fs.readdirSync(dir).filter((n) => n.startsWith('rollout-') && n.endsWith('.jsonl'));
    } catch {
      continue;
    }
    for (const name of names) {
      const file = path.join(dir, name);
      let mtime = 0;
      try {
        mtime = fs.statSync(file).mtimeMs;
      } catch {
        continue;
      }
      if (best && mtime <= best.mtime) continue;
      const meta = readCodexMeta(file);
      if (meta && meta.cwd === cwd && isInteractiveRollout(meta)) best = { file, mtime };
    }
  }
  return best?.file ?? null;
}

const truncate = (s: string, n: number) => (s.length > n ? `${s.slice(0, n - 1)}…` : s);
const oneLine = (s: string) => truncate(s.replace(/\s+/g, ' ').trim(), 90);
const PR_URL = /https:\/\/github\.com\/[\w.-]+\/[\w.-]+\/pull\/\d+/;
const str = (v: unknown) => (typeof v === 'string' ? v : '');
const fileUrl = (p: string) => (p.startsWith('file://') ? decodeURIComponent(p.slice(7)) : p);

/** The command line of a `CommandExecution` (`['/bin/zsh', '-lc', '<cmd>']` → `<cmd>`). */
export function commandLine(command: unknown): string {
  if (typeof command === 'string') return command;
  if (!Array.isArray(command)) return '';
  const parts = command.map(String);
  const flag = parts.findIndex((p) => p === '-lc' || p === '-c');
  return flag >= 0 && parts[flag + 1] ? parts.slice(flag + 1).join(' ') : parts.join(' ');
}

/** `-`/`+` lines of a unified diff as before/after, for the edit card. */
function diffSides(diff: string): { before: string; after: string } {
  const before: string[] = [];
  const after: string[] = [];
  for (const line of diff.split('\n')) {
    if (line.startsWith('@@')) {
      if (before.length || after.length) {
        before.push('⋯');
        after.push('⋯');
      }
    } else if (line.startsWith('-')) before.push(line.slice(1));
    else if (line.startsWith('+')) after.push(line.slice(1));
  }
  return { before: truncate(before.join('\n'), 4000), after: truncate(after.join('\n'), 4000) };
}

/** One tool card per completed item that is a tool (null for text, reasoning and bookkeeping items). */
export function itemTool(item: Record<string, unknown>): ToolCall | null {
  const id = str(item.id) || undefined;
  const status = str(item.status);
  const state: ToolCall['state'] = status === 'failed' || status === 'declined' ? 'error' : status === 'in_progress' ? 'pending' : 'ok';
  switch (item.type) {
    case 'CommandExecution': {
      const command = commandLine(item.command);
      const output = str(item.aggregated_output) || [str(item.stdout), str(item.stderr)].filter(Boolean).join('\n');
      const detail: ToolDetail = { kind: 'shell', command: truncate(command, 2000), description: null, output: output ? trimOutput(output) : null };
      return { name: 'exec_command', hint: oneLine(command), id, state, detail };
    }
    case 'McpToolCall': {
      const server = str(item.server);
      const tool = str(item.tool);
      const result = item.result as { isError?: boolean } | undefined;
      const detail: ToolDetail = { kind: 'mcp', server, tool, input: item.arguments ? truncate(JSON.stringify(item.arguments), 600) : null };
      return { name: `mcp__${server}__${tool}`, hint: `${server}: ${tool}`, id, state: result?.isError || item.error ? 'error' : state, detail };
    }
    case 'FileChange': {
      const changes = Object.entries((item.changes ?? {}) as Record<string, { type?: string; content?: string; unified_diff?: string; move_path?: string | null }>);
      const files = changes.map(([f]) => path.basename(f));
      const hint = oneLine(files.length > 3 ? `${files.slice(0, 3).join(', ')} +${files.length - 3}` : files.join(', '));
      const [first] = changes;
      let detail: ToolDetail | undefined;
      if (changes.length === 1 && first) {
        const [file, c] = first;
        if (c.type === 'add') detail = { kind: 'write', file, lines: str(c.content).split('\n').length };
        else if (c.type === 'update' && c.unified_diff) detail = { kind: 'edit', file, ...diffSides(c.unified_diff) };
      }
      return { name: 'apply_patch', hint, id, state, ...(detail ? { detail } : {}) };
    }
    case 'ImageView': {
      const file = fileUrl(str(item.path));
      return { name: 'view_image', hint: oneLine(path.basename(file)), id, state: 'ok', detail: { kind: 'read', file, line: null } };
    }
    case 'WebSearch': {
      const query = str(item.query);
      return { name: 'web_search', hint: oneLine(query), id, state, detail: { kind: 'web', url: null, query } };
    }
    default:
      return null;
  }
}

/** A legacy `function_call` / `custom_tool_call` / `local_shell_call` as a tool card (its output comes later). */
function legacyTool(p: Record<string, unknown>): ToolCall {
  const name = str(p.name) || (p.type === 'local_shell_call' ? 'shell' : 'tool');
  let input: Record<string, unknown> = {};
  if (typeof p.arguments === 'string') {
    try {
      input = JSON.parse(p.arguments) as Record<string, unknown>;
    } catch {
      input = { input: p.arguments };
    }
  } else if (p.action && typeof p.action === 'object') input = p.action as Record<string, unknown>;
  else if (typeof p.input === 'string') input = { input: p.input };
  const command = commandLine(input.command ?? input.cmd);
  const hint = oneLine(command || str(input.path) || str(input.input).split('\n')[0] || '');
  const call: ToolCall = { name, hint, state: 'pending' };
  if (typeof p.call_id === 'string') call.id = p.call_id;
  if (command) call.detail = { kind: 'shell', command: truncate(command, 2000), description: null, output: null };
  else {
    const detail = toolDetail(name, input);
    if (detail) call.detail = detail;
  }
  return call;
}

/** Text of a legacy output (`output` is a string, or `{output}` JSON, or a list of text blocks). */
function legacyOutput(output: unknown): string {
  if (typeof output === 'string') {
    try {
      const o = JSON.parse(output) as { output?: unknown };
      if (typeof o?.output === 'string') return o.output;
    } catch {
      // Plain text.
    }
    return output;
  }
  if (Array.isArray(output)) return output.map((c) => (c && typeof c === 'object' && 'text' in c ? String((c as { text: unknown }).text) : '')).join('\n');
  return '';
}

function textOf(content: unknown): string {
  if (typeof content === 'string') return content;
  if (!Array.isArray(content)) return '';
  return content
    .map((c) => (c && typeof c === 'object' && typeof (c as { text?: unknown }).text === 'string' ? (c as { text: string }).text : ''))
    .filter(Boolean)
    .join('\n\n');
}

/** Chat built from one shape of the rollout: text messages, with consecutive tool cards grouped under one message. */
class Thread {
  messages: ChatMessage[] = [];
  private toolsById = new Map<string, ToolCall>();

  text(id: string, role: 'user' | 'assistant', text: string, ts: number) {
    const t = text.trim();
    if (!t) return;
    const msg: ChatMessage = { id: `cx:${id}`, role, text: t, ts };
    const pr = t.match(PR_URL);
    if (pr) msg.prUrl = pr[0];
    this.messages.push(withRich(withReply(msg), { streaming: false }));
  }

  tool(id: string, call: ToolCall, ts: number) {
    const last = this.messages.at(-1);
    if (last && last.role === 'tool' && last.tools) {
      last.tools.push(call);
      last.ts = ts;
    } else this.messages.push({ id: `cx:${id}`, role: 'tool', text: '', ts, tools: [call] });
    if (call.id) this.toolsById.set(call.id, call);
  }

  result(callId: string, output: string, failed: boolean) {
    const call = this.toolsById.get(callId);
    if (!call) return;
    call.state = failed ? 'error' : 'ok';
    if (call.detail?.kind === 'shell' && output) call.detail.output = trimOutput(output);
  }
}

export class CodexTracker {
  readonly sessionId: string;
  readonly file: string;
  messages: ChatMessage[] = [];
  lastWriteAt = 0;
  private offset = 0;
  private partial = '';
  private items = new Thread();
  private legacy = new Thread();
  private hasItems = false;
  private seen = new Map<string, string>();

  constructor(file: string, sessionId?: string) {
    this.file = file;
    this.sessionId = sessionId || readCodexMeta(file)?.id || path.basename(file, '.jsonl').slice(-36);
  }

  /** Parse what was appended since the last call and return the messages that were added or changed. */
  async refresh(): Promise<ChatMessage[]> {
    let size = 0;
    try {
      size = fs.statSync(this.file).size;
    } catch {
      return [];
    }
    if (size < this.offset) {
      // Rewritten from scratch (never by Codex today): start over.
      this.offset = 0;
      this.partial = '';
      this.items = new Thread();
      this.legacy = new Thread();
      this.hasItems = false;
    }
    if (size > this.offset) {
      const fd = fs.openSync(this.file, 'r');
      try {
        const buf = Buffer.alloc(size - this.offset);
        fs.readSync(fd, buf, 0, buf.length, this.offset);
        this.offset = size;
        const text = this.partial + buf.toString('utf8');
        const lines = text.split('\n');
        this.partial = lines.pop() ?? '';
        for (const line of lines) if (line.trim()) this.line(line);
      } finally {
        fs.closeSync(fd);
      }
    }
    let next = this.hasItems ? this.items.messages : this.legacy.messages;
    if (next.length > config.maxMessagesPerSession) next = next.slice(-config.maxMessagesPerSession);
    const changed: ChatMessage[] = [];
    const seen = new Map<string, string>();
    for (const m of next) {
      const sig = `${m.text.length}:${m.ts}:${m.tools?.map((t) => t.state ?? '').join(',') ?? ''}`;
      seen.set(m.id, sig);
      if (this.seen.get(m.id) !== sig) changed.push({ ...m, ...(m.tools ? { tools: m.tools.map((t) => ({ ...t })) } : {}) });
    }
    this.seen = seen;
    this.messages = next;
    if (changed.length) this.lastWriteAt = Math.max(this.lastWriteAt, ...changed.map((m) => m.ts));
    return changed;
  }

  private line(line: string) {
    let o: { timestamp?: string; type?: string; payload?: Record<string, unknown> };
    try {
      o = JSON.parse(line);
    } catch {
      return;
    }
    const p = o.payload;
    if (!p || typeof p !== 'object') return;
    const ts = o.timestamp ? Date.parse(o.timestamp) || Date.now() : Date.now();
    if (o.type === 'event_msg' && p.type === 'item_completed' && p.item && typeof p.item === 'object') {
      this.hasItems = true;
      const item = p.item as Record<string, unknown>;
      const id = str(item.id) || `${ts}`;
      if (item.type === 'UserMessage') this.items.text(id, 'user', textOf(item.content), ts);
      else if (item.type === 'AgentMessage') this.items.text(id, 'assistant', textOf(item.content), ts);
      else {
        const call = itemTool(item);
        if (call) this.items.tool(id, call, ts);
      }
      return;
    }
    if (this.hasItems) return;
    // Legacy rollouts (before item events).
    if (o.type === 'event_msg' && p.type === 'user_message') this.legacy.text(`u${ts}`, 'user', str(p.message), ts);
    else if (o.type === 'event_msg' && p.type === 'agent_message') this.legacy.text(`a${ts}`, 'assistant', str(p.message), ts);
    else if (o.type === 'response_item' && (p.type === 'function_call' || p.type === 'custom_tool_call' || p.type === 'local_shell_call')) {
      this.legacy.tool(str(p.call_id) || str(p.id) || `${ts}`, legacyTool(p), ts);
    } else if (o.type === 'response_item' && (p.type === 'function_call_output' || p.type === 'custom_tool_call_output' || p.type === 'local_shell_call_output')) {
      const output = legacyOutput(p.output);
      this.legacy.result(str(p.call_id), output, /exit code: [1-9]|"exit_code":\s*[1-9]/i.test(output.slice(0, 400)));
    }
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

const trackers = new Map<string, CodexTracker>();
/** When each pane last looked its rollout up by cwd: at most every `RELOCATE_MS`, since it stats a week of files. */
const lookedUp = new Map<string, number>();
const RELOCATE_MS = 10_000;

/** The tracker for a Codex pane, keyed by pane (the user can start a new session in it with `/new`). */
export function getCodexTracker(paneId: string, sessionId: string | null, cwd: string): CodexTracker | null {
  const existing = trackers.get(paneId);
  // A known session id that matches: no lookup. Otherwise look again now and then, since the newest rollout in the
  // cwd can change (and a pane with none yet gets one when its first turn starts).
  if (existing && sessionId && existing.sessionId === sessionId) return existing;
  const now = Date.now();
  if (!sessionId && now - (lookedUp.get(paneId) ?? 0) < RELOCATE_MS) return existing ?? null;
  lookedUp.set(paneId, now);
  const file = locateCodexRollout(sessionId, cwd);
  if (!file) return null;
  if (existing && existing.file === file) return existing;
  const t = new CodexTracker(file, sessionId ?? undefined);
  trackers.set(paneId, t);
  return t;
}

export function dropCodexTracker(paneId: string) {
  trackers.delete(paneId);
  lookedUp.delete(paneId);
}

export function codexPanes(): Iterable<string> {
  return trackers.keys();
}
