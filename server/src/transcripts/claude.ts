import fs from 'node:fs';
import fsp from 'node:fs/promises';
import path from 'node:path';
import type { ChatMessage, ToolCall } from '@shephrd/shared';
import { config } from '../config.ts';
import { withChatMedia } from '../media/chat-media.ts';
import { toolResultImages } from '../media/tool-images.ts';
import { withRich } from '../rich-ui/attach.ts';
import { withReply } from './reply.ts';
import { withNotice } from './notice.ts';
import { resultText, toolDetail, trimOutput } from './tool-detail.ts';
import { stats } from './stats.ts';
import { streamMessageId, streamStart, wasStreamed } from './streamed.ts';

/**
 * Reads Claude Code session transcripts (`~/.claude/projects/<cwd-slug>/<session>.jsonl`)
 * incrementally and turns them into chat messages: human prompts, assistant prose, grouped
 * tool calls and PR links. Thinking blocks, tool results and sidechains are dropped.
 */

const pathCache = new Map<string, { path: string | null; checkedAt: number }>();

export function locateTranscript(sessionId: string, cwd?: string): string | null {
  const cached = pathCache.get(sessionId);
  if (cached?.path && fs.existsSync(cached.path)) return cached.path;
  if (cached && !cached.path && Date.now() - cached.checkedAt < 10_000) return null;

  const file = `${sessionId}.jsonl`;
  let found: string | null = null;
  if (cwd) {
    const guess = path.join(config.claudeProjectsDir, cwd.replace(/[^a-zA-Z0-9]/g, '-'), file);
    if (fs.existsSync(guess)) found = guess;
  }
  if (!found) {
    try {
      for (const dir of fs.readdirSync(config.claudeProjectsDir)) {
        const candidate = path.join(config.claudeProjectsDir, dir, file);
        if (fs.existsSync(candidate)) {
          found = candidate;
          break;
        }
      }
    } catch {
      // projects dir missing: no transcripts on this machine
    }
  }
  pathCache.set(sessionId, { path: found, checkedAt: Date.now() });
  return found;
}

const truncate = (s: string, n: number) => (s.length > n ? `${s.slice(0, n - 1)}…` : s);

/** A tool call's one-line hint in the chat (its description, command, file…). Shared with the eve tracker. */
export function toolHint(input: Record<string, unknown> | undefined): string {
  if (!input) return '';
  const pick = (k: string) => (typeof input[k] === 'string' ? (input[k] as string) : '');
  const hint =
    pick('description') ||
    pick('command') ||
    (pick('file_path') && path.basename(pick('file_path'))) ||
    pick('pattern') ||
    pick('url') ||
    pick('skill') ||
    pick('query') ||
    pick('prompt');
  return truncate(hint.replace(/\s+/g, ' ').trim(), 90);
}

/** Turn a raw user string into what the human actually typed, or null to hide it. */
function cleanUserText(raw: string): string | null {
  let text = raw.replace(/<system-reminder>[\s\S]*?<\/system-reminder>/g, '').trim();
  if (!text) return null;
  const cmd = text.match(/<command-name>([\s\S]*?)<\/command-name>/);
  if (cmd) {
    const args = text.match(/<command-args>([\s\S]*?)<\/command-args>/)?.[1]?.trim() ?? '';
    return `${cmd[1]!.trim()}${args ? ` ${args}` : ''}`;
  }
  if (/^<(local-command-stdout|local-command-stderr|local-command-caveat|bash-stdout|bash-stderr)>/.test(text)) {
    return null;
  }
  const bash = text.match(/^<bash-input>([\s\S]*?)<\/bash-input>/);
  if (bash) return `! ${bash[1]!.trim()}`;
  if (text.startsWith('Caveat:')) return null;
  // Text pasted into the prompt arrives wrapped; keep the content, drop the wrapper tags.
  text = text.replace(/<\/?pasted_content[^>]*>/g, '').trim();
  text = text.replace(/\[Image #\d+\]/g, '🖼');
  return text;
}

function taskNotificationText(raw: string): string {
  const summary = raw.match(/<summary>([\s\S]*?)<\/summary>/)?.[1];
  const status = raw.match(/<status>([\s\S]*?)<\/status>/)?.[1];
  const base = summary ?? raw.replace(/<[^>]+>/g, ' ');
  return truncate(`${status ? `[${status.trim()}] ` : ''}${base.replace(/\s+/g, ' ').trim()}`, 400);
}

interface TranscriptLine {
  type?: string;
  uuid?: string;
  timestamp?: string;
  isSidechain?: boolean;
  isMeta?: boolean;
  /** Claude Code's continuation summary after a context compaction (a `user` line, but not one you typed). */
  isCompactSummary?: boolean;
  isApiErrorMessage?: boolean;
  origin?: { kind?: string; body?: string };
  message?: { id?: string; content?: unknown };
  /** `type: 'attachment'`: a `queued_command` is a message you sent while the agent was mid-turn (see `ingest`). */
  attachment?: { type?: string; prompt?: unknown; commandMode?: string; timestamp?: string };
  prUrl?: string;
  prNumber?: number;
}

/** The Workspace agent's Session tools whose result names the Session they acted on (`sent` / `orchestratorId`). */
export const SESSION_TARGET_TOOLS = /__(send_to_session|spawn_session)$/;

/** The Session tools whose chat row shows what they returned (`ToolCall.result`): the tab to open, or why it failed. */
export const SESSION_RESULT_TOOLS = /__(spawn_session|send_to_session|close_session|reopen_session)$/;
export const sessionResult = (s: string) => (s.length > 600 ? `${s.slice(0, 599)}…` : s);

/** The Session id in a `send_to_session` / `spawn_session` result (`{"sent":"wH:tCP"}`, `{"orchestratorId":"wH:tCP"}`). */
export function sessionTargetOf(result: string): string | null {
  try {
    const o = JSON.parse(result) as { sent?: unknown; orchestratorId?: unknown };
    const id = typeof o.sent === 'string' ? o.sent : typeof o.orchestratorId === 'string' ? o.orchestratorId : null;
    return id || null;
  } catch {
    return null; // "No Session …" and other plain-text failures: it acted on nothing.
  }
}

export class TranscriptTracker {
  readonly sessionId: string;
  readonly file: string;
  messages: ChatMessage[] = [];
  lastWriteAt = 0;
  /** When `getTracker` last handed this tracker out (ms epoch): `pruneTrackers` drops it only once it sits unused. */
  usedAt = 0;
  private offset = 0;
  private remainder = '';
  private lastAssistantMsgId: string | null = null;
  /**
   * The API message the last text message came from and how many text messages it has made: a streamed reply's
   * messages are named `streamMessageId(msgId, n)` (streamed.ts), the ids its live text went out under.
   */
  private segmentOf: { msgId: string; count: number } | null = null;
  /** Claude re-logs `pr-link` for the same PR; announce each PR once. */
  private seenPrs = new Set<string>();
  /**
   * The Session each `send_to_session` / `spawn_session` call acted on, by tool-use id, from its result. Kept off the
   * wire: the Workspace agent's message acks (`ack.ts`) read it.
   */
  readonly sessionTargets = new Map<string, string>();
  /** Ids of assistant messages that are API errors (`isApiErrorMessage`): a turn that failed. Read by the acks. */
  readonly apiErrors = new Set<string>();
  private reading: Promise<ChatMessage[]> | null = null;

  constructor(sessionId: string, file: string) {
    this.sessionId = sessionId;
    this.file = file;
  }

  /** Read anything appended since last call. Returns messages that were added or changed. */
  refresh(): Promise<ChatMessage[]> {
    if (!this.reading) {
      const from = this.offset;
      this.reading = this.readNew().finally(() => {
        stats.transcriptPoll(Math.max(0, this.offset - from));
        this.reading = null;
      });
    }
    return this.reading;
  }

  lastAssistantText(): string | null {
    for (let i = this.messages.length - 1; i >= 0; i--) {
      const m = this.messages[i]!;
      if (m.role === 'assistant' && m.text.trim()) return m.text;
    }
    return null;
  }

  lastUserText(): string | null {
    for (let i = this.messages.length - 1; i >= 0; i--) {
      const m = this.messages[i]!;
      if (m.role === 'user') return m.text;
    }
    return null;
  }

  private async readNew(): Promise<ChatMessage[]> {
    let stat: fs.Stats;
    try {
      stat = await fsp.stat(this.file);
    } catch {
      return [];
    }
    this.lastWriteAt = stat.mtimeMs;
    if (stat.size < this.offset) this.reset();
    if (stat.size === this.offset) return [];

    const fh = await fsp.open(this.file, 'r');
    const changed = new Map<string, ChatMessage>();
    try {
      const chunkSize = 1 << 20;
      const buf = Buffer.alloc(chunkSize);
      while (this.offset < stat.size) {
        const { bytesRead } = await fh.read(buf, 0, Math.min(chunkSize, stat.size - this.offset), this.offset);
        if (bytesRead <= 0) break;
        this.offset += bytesRead;
        for (const m of this.ingestText(buf.subarray(0, bytesRead).toString('utf8'))) changed.set(m.id, m);
      }
    } finally {
      await fh.close();
    }
    return [...changed.values()];
  }

  /** Forget everything read: the file was rewritten (or the box's was replaced), so it is read again from its start. */
  reset() {
    this.offset = 0;
    this.remainder = '';
    this.messages = [];
    this.seenPrs.clear();
    this.segmentOf = null;
    this.sessionTargets.clear();
    this.apiErrors.clear();
  }

  /**
   * Parse text appended to the transcript (a partial last line waits for the next call) and return the messages added or
   * changed. `readNew` feeds it from the local file; a cloud box's transcript, read over exec, is fed here
   * (`cloud/transcript.ts`), so both go through the one parser.
   */
  ingestText(chunk: string): ChatMessage[] {
    const changed = new Map<string, ChatMessage>();
    const lines = (this.remainder + chunk).split('\n');
    this.remainder = lines.pop() ?? '';
    for (const line of lines) {
      if (!line) continue;
      try {
        for (const m of this.ingest(JSON.parse(line) as TranscriptLine)) changed.set(m.id, m);
      } catch {
        // Partial or foreign line; skip.
      }
    }
    if (this.messages.length > config.maxMessagesPerSession) {
      this.messages = this.messages.slice(-config.maxMessagesPerSession);
    }
    return [...changed.values()];
  }

  /**
   * Tool results: mark each call ok or failed and keep a shell command's output (trimmed), so the chat can show what a
   * command printed. Returns the messages whose calls changed. Results are matched by tool-use id, newest first.
   */
  private results(content: { type?: string; tool_use_id?: unknown; is_error?: unknown; content?: unknown }[]): ChatMessage[] {
    const changed = new Map<string, ChatMessage>();
    for (const r of content) {
      if (typeof r.tool_use_id !== 'string') continue;
      for (let i = this.messages.length - 1; i >= Math.max(0, this.messages.length - 40); i--) {
        const m = this.messages[i]!;
        const call = m.tools?.find((t) => t.id === r.tool_use_id);
        if (!call) continue;
        call.state = r.is_error === true ? 'error' : 'ok';
        const images = toolResultImages(r.content);
        if (images.length) call.images = images;
        if (call.detail?.kind === 'shell') call.detail.output = trimOutput(resultText(r.content));
        if (SESSION_RESULT_TOOLS.test(call.name)) call.result = sessionResult(resultText(r.content));
        if (call.state === 'ok' && SESSION_TARGET_TOOLS.test(call.name)) {
          const target = sessionTargetOf(resultText(r.content));
          if (target) this.sessionTargets.set(r.tool_use_id, target);
        }
        changed.set(m.id, m);
        break;
      }
    }
    return [...changed.values()];
  }

  /**
   * A new assistant text message's id and time: the line's uuid and timestamp, or for a reply whose text was streamed to
   * viewers (streamed.ts) the id and start time it streamed under, so the finished message replaces the streamed one in
   * place in the apps instead of joining it or moving.
   */
  private textId(line: TranscriptLine, id: string, ts: number): { id: string; ts: number } {
    const msgId = line.message?.id;
    if (!msgId) return { id, ts };
    const n = this.segmentOf?.msgId === msgId ? this.segmentOf.count : 0;
    this.segmentOf = { msgId, count: n + 1 };
    if (!wasStreamed(this.sessionId, msgId)) return { id, ts };
    // And the time it started streaming, the `ts` the apps sorted it by: it keeps its place when it is finalized.
    return { id: streamMessageId(msgId, n), ts: streamStart(this.sessionId, msgId, n) ?? ts };
  }

  private push(msg: ChatMessage): ChatMessage {
    this.messages.push(msg);
    return msg;
  }

  private ingest(line: TranscriptLine): ChatMessage[] {
    if (line.isSidechain) return [];
    const ts = line.timestamp ? Date.parse(line.timestamp) : Date.now();
    const id = line.uuid ?? `${this.sessionId}:${this.offset}:${Math.random()}`;
    const out: ChatMessage[] = [];

    if (line.type === 'pr-link' && line.prUrl) {
      if (this.seenPrs.has(line.prUrl)) return [];
      this.seenPrs.add(line.prUrl);
      out.push(this.push({ id: `pr:${line.prUrl}:${ts}`, role: 'system', text: `Opened PR #${line.prNumber ?? ''}`.trim(), prUrl: line.prUrl, ts }));
      this.lastAssistantMsgId = null;
      return out;
    }

    // A message you sent while the agent was mid-turn is absorbed into that turn: Claude Code logs it only as a
    // `queued_command` attachment (and a `queue-operation` remove, reason `absorbed_mid_turn`), never as a `user` line.
    // Without this the chat never showed it, and the app's optimistic bubble waited forever for its echo.
    if (line.type === 'attachment' && line.attachment?.type === 'queued_command') {
      const a = line.attachment;
      if (typeof a.prompt !== 'string' || (a.commandMode && a.commandMode !== 'prompt')) return [];
      return this.ingest({ type: 'user', uuid: line.uuid, timestamp: a.timestamp ?? line.timestamp, message: { content: a.prompt } });
    }

    if (line.type === 'user' && !line.isMeta) {
      const content = line.message?.content;
      const kind = line.origin?.kind;
      let raw = '';
      if (typeof content === 'string') raw = content;
      else if (Array.isArray(content)) {
        if (content.every((c) => c?.type === 'tool_result')) return this.results(content);
        raw = content
          .filter((c) => c?.type === 'text')
          .map((c) => c.text as string)
          .join('\n');
      }
      if (!raw.trim()) return [];
      if (raw.startsWith('Base directory for this skill')) return [];
      this.lastAssistantMsgId = null;
      if (kind === 'task-notification' || raw.startsWith('<task-notification>')) {
        out.push(this.push({ id, role: 'system', text: taskNotificationText(raw), ts }));
        return out;
      }
      if (kind === 'peer') {
        const body = line.origin?.body ?? raw;
        const report = body.split('The report follows:')[1] ?? body;
        out.push(this.push({ id, role: 'system', text: `Subagent report\n\n${truncate(report.replace(/^ {2}/gm, '').trim(), 1500)}`, ts }));
        return out;
      }
      const text = cleanUserText(raw);
      // A reply's header becomes `replyTo` (reply.ts); a `[report]` / `[reminder]` Shephrd wrote carries its parsed
      // `notice` (notice.ts): both apps fold it the same way. A compaction summary is flagged by Claude Code itself.
      // Its local markdown images point at their stored copies, like assistant text (`withRich` does that there), before
      // `withNotice` copies a report's body out of the text.
      if (text) out.push(this.push(withNotice(withChatMedia(withReply({ id, role: 'user', text, ts })), line.isCompactSummary === true)));
      return out;
    }

    if (line.type === 'assistant') {
      const content = line.message?.content;
      if (!Array.isArray(content)) return [];
      const msgId = line.message?.id ?? id;
      for (const part of content) {
        if (part?.type === 'text' && typeof part.text === 'string' && part.text.trim()) {
          const last = this.messages.at(-1);
          if (last?.role === 'assistant' && this.lastAssistantMsgId === msgId) {
            last.text += `\n\n${part.text}`;
            // Each JSONL line holds a complete text block, so the message is never mid-block here (not streaming).
            out.push(withRich(last));
          } else {
            out.push(this.push(withRich({ ...this.textId(line, id, ts), role: 'assistant', text: part.text })));
          }
          if (line.isApiErrorMessage) this.apiErrors.add(this.messages.at(-1)!.id);
          this.lastAssistantMsgId = msgId;
        } else if (part?.type === 'tool_use') {
          const name = String(part.name ?? 'tool');
          const call: ToolCall = { name, hint: toolHint(part.input), state: 'pending' };
          if (typeof part.id === 'string') call.id = part.id;
          const detail = toolDetail(name, part.input as Record<string, unknown> | undefined);
          if (detail) call.detail = detail;
          const last = this.messages.at(-1);
          if (last?.role === 'tool') {
            last.tools = [...(last.tools ?? []), call];
            last.ts = ts;
            out.push(last);
          } else {
            out.push(this.push({ id: `tool:${id}`, role: 'tool', text: '', tools: [call], ts }));
          }
          this.lastAssistantMsgId = null;
        }
      }
      return out;
    }
    return out;
  }
}

const trackers = new Map<string, TranscriptTracker>();

/**
 * Whether a transcript was written by a headless Agent SDK / print-mode run (`entrypoint` `sdk-ts`, `sdk-cli`, …) and
 * never by interactive Claude Code (`cli`). Reads the first 256 KB, where every line carries the entrypoint. Cached.
 */
const headlessCache = new Map<string, boolean>();
export function isHeadlessTranscript(file: string): boolean {
  const hit = headlessCache.get(file);
  if (hit !== undefined) return hit;
  let head = '';
  try {
    const fd = fs.openSync(file, 'r');
    try {
      const buf = Buffer.alloc(256 * 1024);
      head = buf.subarray(0, fs.readSync(fd, buf, 0, buf.length, 0)).toString('utf8');
    } finally {
      fs.closeSync(fd);
    }
  } catch {
    return false;
  }
  const entries = new Set([...head.matchAll(/"entrypoint":"([^"]+)"/g)].map((m) => m[1]!));
  const headless = entries.size > 0 && !entries.has('cli') && [...entries].every((e) => e.startsWith('sdk'));
  // Only a verdict from a file with entries is final; an empty new file is checked again next time.
  if (entries.size) headlessCache.set(file, headless);
  return headless;
}

/**
 * The tracker for a Claude Code session. `opts.pane`: the session is the one herdr reports for a terminal pane, which
 * always runs interactive Claude Code, so a headless transcript (the server's own Agent SDK Workspace agent, a
 * `claude -p` run) is refused: herdr bound it to the pane by mistake (a pane identity leaked into a headless run's
 * environment), and reading it would give the pane another Workspace's conversation, PRs and reports.
 */
export function getTracker(sessionId: string, cwd?: string, opts: { pane?: boolean } = {}): TranscriptTracker | null {
  const existing = trackers.get(sessionId);
  if (existing) {
    if (opts.pane && isHeadlessTranscript(existing.file)) return null;
    existing.usedAt = Date.now();
    return existing;
  }
  const file = locateTranscript(sessionId, cwd);
  if (!file) return null;
  if (opts.pane && isHeadlessTranscript(file)) return null;
  const tracker = new TranscriptTracker(sessionId, file);
  tracker.usedAt = Date.now();
  trackers.set(sessionId, tracker);
  stats.trackerCreated();
  return tracker;
}

export function allTrackers(): Iterable<TranscriptTracker> {
  return trackers.values();
}

export function dropTracker(sessionId: string) {
  trackers.delete(sessionId);
}

/** How long a tracker no pane holds is kept after its last `getTracker`. */
export const TRACKER_IDLE_MS = 10 * 60_000;

/**
 * Drop the trackers nobody uses any more, to bound memory: not in `keep` (the sessions live panes hold) and not asked
 * for in `idleMs`. A tracker is only ever dropped by age, never because one caller didn't hold it: the Workspace agents'
 * headless sessions and Workers' transcripts have no pane in the fleet poll, and dropping them each tick made the next
 * read re-parse the whole JSONL and send every message again (≈27 MB parsed and ≈400 KB/s of SSE, docs/plans/speed.md).
 */
export function pruneTrackers(keep: Set<string>, now = Date.now(), idleMs = TRACKER_IDLE_MS) {
  for (const [sessionId, t] of trackers) if (!keep.has(sessionId) && now - t.usedAt > idleMs) trackers.delete(sessionId);
}
