import type { ChatMessage, ToolCall } from '@shephrd/shared';
import { config } from '../config.ts';
import { withChatMedia } from '../media/chat-media.ts';
import { withRich } from '../rich-ui/attach.ts';
import { withReply } from './reply.ts';
import { withNotice } from './notice.ts';
import { isOpaqueReasoning, mayBeOpaqueReasoning, readableReasoning } from './opaque.ts';
import { toolDetail, trimOutput } from './tool-detail.ts';
import { SESSION_RESULT_TOOLS, SESSION_TARGET_TOOLS, sessionResult, sessionTargetOf, toolHint } from './claude.ts';

/**
 * The eve orchestrator's chat (server/src/workspace-agent/eve-backend.ts), read from eve's own session event stream
 * rather than a Claude Code JSONL: the same `ChatMessage`s the Claude tracker builds, so every client — the Mac app,
 * the iPhone, the LAN app — and every decorator (acks, decision cards, paging, rich UI, notices) works unchanged.
 *
 * - `delivery.consumed` → your message (role `user`), without the `<shephrd-context>` block the backend prepends.
 *   `[report]`/`[reminder]` batches fold into their notices exactly as on Claude (`withNotice`).
 * - `content.delta` / `content.completed` of a text part → assistant prose, **streaming**: the message grows with each
 *   event and is replaced by the part's whole value when it completes. A reasoning part is a message of its own with
 *   `reasoning` set (the apps draw a "Thinking…" fold); `interaction.opened` → what eve asked, as an assistant message.
 * - `call.requested` / `call.settled` → tool calls grouped into `tool` messages, named the way the Claude path names
 *   them so chips and anchors match: shephrd's tools as `mcp__shephrd__<name>`, `run_command` as `Bash` (with its
 *   output), eve's `read_file` as `Read`.
 * - A failed turn → an assistant line with the error, flagged in `apiErrors` (the acks show it as failed).
 */

type Json = unknown;

/** The subset of eve's session events (eve/client `SessionStreamEvent`, stream v27) the fold reads. */
export interface EveEvent {
  readonly type: string;
  readonly data?: unknown;
  readonly scope?: { readonly turnId?: string };
  readonly meta?: { readonly position?: { readonly line: number; readonly index: number }; readonly at?: string; readonly next?: number };
}

/** eve's own framework tools, kept under their own names; everything else came from shephrd's catalog. */
const EVE_TOOLS = new Set(['read_file', 'bash', 'write_file', 'edit_file', 'glob', 'grep', 'web_fetch', 'web_search', 'sleep', 'no_reply', 'agent', 'workflow']);

/** One eve call as the chat names it (the Claude path's names, so the app's chips and card anchors match). Pure. */
export function chatTool(name: string, input: Record<string, unknown>): { name: string; input: Record<string, unknown> } {
  if (name === 'run_command') return { name: 'Bash', input: { command: input.command } };
  if (name === 'read_file') return { name: 'Read', input: { file_path: input.filePath ?? input.file_path ?? input.path } };
  if (EVE_TOOLS.has(name) || name.includes('__')) return { name, input };
  return { name: `mcp__shephrd__${name}`, input };
}

/**
 * eve-agent/agent/lib/model-guard.ts sends this character as a text delta when a model reply failed part-way and was
 * retried: eve joins a step's deltas into one part, so what the reply reads as is the text after the last one.
 */
const RESTART = '\uE000';
export const afterRestart = (text: string) => text.slice(text.lastIndexOf(RESTART) + 1);

const CONTEXT = /<shephrd-context[\s\S]*?<\/shephrd-context>\s*/g;

/** What you typed, without the per-turn context block the backend prepends. Pure. */
export function userText(parts: unknown): string {
  if (!Array.isArray(parts)) return '';
  return parts
    .filter((p): p is { kind: 'text'; text: string } => !!p && typeof p === 'object' && (p as { kind?: unknown }).kind === 'text' && typeof (p as { text?: unknown }).text === 'string')
    .map((p) => p.text)
    .join('\n')
    .replace(CONTEXT, '')
    .trim();
}

function outputText(output: Json): string {
  if (typeof output === 'string') return output;
  if (output == null) return '';
  return JSON.stringify(output);
}

const str = (v: Json) => (typeof v === 'string' ? v : '');

/** Anything earlier than this is not a real event time (eve stamps progress records before its first commit with the epoch). */
const MIN_REAL_TS = Date.UTC(2020, 0, 1);

/** When an event happened: eve's own time when it is a real one, else the moment we read it. Never 0. Pure. */
export function eventTs(ev: EveEvent, now = Date.now()): number {
  const t = ev.meta?.at ? Date.parse(ev.meta.at) : NaN;
  return Number.isFinite(t) && t >= MIN_REAL_TS ? t : now;
}

/** Tokens one turn spent, summed over its model calls (eve's `usage.recorded`). */
export interface TurnUsage {
  inputTokens: number;
  outputTokens: number;
  cacheReadTokens: number;
  cacheWriteTokens: number;
  costUsd: number;
  calls: number;
}

const num = (v: Json) => (typeof v === 'number' && Number.isFinite(v) ? v : 0);

/** The fold: eve events in, chat messages out. Pure state, no I/O, for tests. */
export class EveFold {
  messages: ChatMessage[] = [];
  readonly sessionTargets = new Map<string, string>();
  readonly apiErrors = new Set<string>();
  /** Token usage per turn id (`''` when eve gave the usage no turn), from `usage.recorded`. */
  readonly usage = new Map<string, TurnUsage>();
  /** Time of the latest event applied. */
  lastEventTs = 0;
  /** Called once per settled turn with its usage, if any (the tracker logs it). */
  onTurnUsage?: (turnId: string, usage: TurnUsage) => void;
  /** A text part's kind, from its announcing delta; reasoning parts are skipped. */
  private readonly partKinds = new Map<string, string>();
  /**
   * Reasoning as it streamed, by part id, until the part completes: text that may still turn out to be an opaque payload
   * (`opaque.ts`). It becomes a message once it reads as prose, or is judged whole when the part completes. The message
   * shows only the readable part of it.
   */
  private readonly streamedReasoning = new Map<string, string>();
  private readonly calls = new Map<string, { msg: ChatMessage; call: ToolCall }>();

  /** Apply one event; the messages it added or changed. */
  apply(ev: EveEvent): ChatMessage[] {
    const d = (ev.data && typeof ev.data === 'object' ? ev.data : {}) as Record<string, Json>;
    const ts = eventTs(ev);
    this.lastEventTs = ts;
    switch (ev.type) {
      case 'delivery.consumed': {
        const text = userText(d.parts);
        if (!text) return [];
        return [this.push(withNotice(withChatMedia(withReply({ id: `eve:${str(d.deliveryId)}`, role: 'user', text, ts }))))];
      }
      case 'content.delta': {
        const partId = str(d.partId);
        if (!partId) return [];
        if (typeof d.kind === 'string') this.partKinds.set(partId, d.kind);
        const kind = this.partKinds.get(partId);
        if (kind === 'reasoning') return this.reasoning(partId, str(d.delta), false, ts);
        if (kind !== 'text') return [];
        const id = `eve:${partId}`;
        const existing = this.messages.find((m) => m.id === id);
        if (existing) {
          existing.text = afterRestart(existing.text + str(d.delta));
          existing.streaming = true;
          return [withRich(existing, { streaming: true })];
        }
        return [this.push(withRich({ id, role: 'assistant', text: afterRestart(str(d.delta)), ts, streaming: true }, { streaming: true }))];
      }
      case 'content.completed': {
        const partId = str(d.partId);
        if (d.kind === 'reasoning' && partId) return this.reasoning(partId, typeof d.value === 'string' ? d.value : null, true, ts);
        if (d.kind !== 'text' || !partId) return [];
        const id = `eve:${partId}`;
        const value = typeof d.value === 'string' ? afterRestart(d.value) : null;
        const existing = this.messages.find((m) => m.id === id);
        if (existing) {
          if (value !== null && !value.trim()) {
            // A failed try's partial reply, and the retry said nothing: nothing to show.
            this.messages = this.messages.filter((m) => m !== existing);
            return [];
          }
          if (value !== null) existing.text = value;
          delete existing.streaming;
          return [withRich(existing)];
        }
        if (!value?.trim()) return [];
        return [this.push(withRich({ id, role: 'assistant', text: value, ts }))];
      }
      case 'call.requested': {
        const cap = (d.capability ?? {}) as { kind?: string; name?: string; hidden?: boolean };
        if (cap.kind === 'control' || cap.hidden) return [];
        const callId = str(d.callId);
        const raw = d.input && typeof d.input === 'object' && !Array.isArray(d.input) ? (d.input as Record<string, unknown>) : {};
        const named = chatTool(String(cap.name ?? 'tool'), raw);
        const call: ToolCall = { id: callId, name: named.name, hint: toolHint(named.input), state: d.inputError ? 'error' : 'pending' };
        const detail = toolDetail(named.name, named.input);
        if (detail) call.detail = detail;
        const last = this.messages.at(-1);
        let msg: ChatMessage;
        if (last?.role === 'tool') {
          last.tools = [...(last.tools ?? []), call];
          last.ts = ts;
          msg = last;
        } else {
          msg = this.push({ id: `tool:eve:${callId}`, role: 'tool', text: '', tools: [call], ts });
        }
        this.calls.set(callId, { msg, call });
        return [msg];
      }
      case 'call.progress': {
        // A running call's own label ("Searching the web…"): the step's hint while it runs.
        const hit = this.calls.get(str(d.callId));
        const label = str(d.label);
        if (!hit || !label || hit.call.state !== 'pending') return [];
        hit.call.hint = label;
        hit.msg.tools = [...(hit.msg.tools ?? [])];
        return [hit.msg];
      }
      case 'interaction.opened': {
        // eve's own approval or question (a tool that needs a yes, ask_question). shephrd answers through its own cards, so
        // the turn is cancelled (eve-backend.ts); what it asked is shown here so the answer can be typed in the chat.
        const req = (d.request ?? {}) as { kind?: unknown; title?: unknown; prompt?: unknown; options?: unknown };
        if (req.kind === 'sign-in') return [];
        const options = Array.isArray(req.options) ? (req.options as { label?: unknown }[]).map((o) => str(o?.label)).filter(Boolean) : [];
        const head = str(req.title) || (req.kind === 'approval' ? 'Approval needed' : 'The agent asked');
        const text = [`**${head}**`, str(req.prompt), options.length ? `Options: ${options.join(' · ')}` : ''].filter(Boolean).join('\n\n');
        return [this.push(withRich({ id: `eve:interaction:${str(d.interactionId)}`, role: 'assistant', text, ts }))];
      }
      case 'call.settled': {
        const hit = this.calls.get(str(d.callId));
        if (!hit) return [];
        const ok = d.outcome === 'completed';
        hit.call.state = ok ? 'ok' : 'error';
        const out = ok ? outputText(d.output) : str((d.error as { message?: unknown } | undefined)?.message) || str(d.reason);
        if (hit.call.detail?.kind === 'shell') hit.call.detail.output = trimOutput(out);
        if (SESSION_RESULT_TOOLS.test(hit.call.name)) hit.call.result = sessionResult(out);
        if (ok && SESSION_TARGET_TOOLS.test(hit.call.name)) {
          const target = sessionTargetOf(out);
          if (target) this.sessionTargets.set(str(d.callId), target);
        }
        // Keep `tools` a fresh array so a diff by reference sees the change.
        hit.msg.tools = [...(hit.msg.tools ?? [])];
        return [hit.msg];
      }
      case 'usage.recorded': {
        const u = (d.usage ?? {}) as Record<string, Json>;
        const turnId = ev.scope?.turnId ?? '';
        const t = this.usage.get(turnId) ?? { inputTokens: 0, outputTokens: 0, cacheReadTokens: 0, cacheWriteTokens: 0, costUsd: 0, calls: 0 };
        t.inputTokens += num(u.inputTokens);
        t.outputTokens += num(u.outputTokens);
        t.cacheReadTokens += num(u.cacheReadTokens);
        t.cacheWriteTokens += num(u.cacheWriteTokens);
        t.costUsd += num(u.costUsd);
        t.calls += 1;
        this.usage.set(turnId, t);
        return [];
      }
      case 'turn.settled': {
        // A reply cut off mid-text (a failed turn) is no longer arriving.
        const stale = this.messages.filter((m) => m.streaming);
        for (const m of stale) delete m.streaming;
        const spent = this.usage.get(str(d.turnId)) ?? this.usage.get(ev.scope?.turnId ?? '');
        if (spent) this.onTurnUsage?.(str(d.turnId), spent);
        if (d.outcome !== 'failed') return stale.map((m) => withRich(m));
        const err = (d.error ?? {}) as { message?: unknown; code?: unknown };
        const id = `eve:turn:${str(d.turnId)}`;
        const msg = this.push({ id, role: 'assistant', text: `The turn failed: ${str(err.message) || str(err.code) || 'unknown error'}`, ts });
        this.apiErrors.add(id);
        return [...stale, msg];
      }
      case 'session.ended':
        return [this.push({ id: `eve:ended:${ev.meta?.position?.line ?? ts}`, role: 'system', text: 'This conversation ended.', ts })];
      default:
        return [];
    }
  }

  /**
   * A reasoning part as a message of its own (`reasoning`, text empty): it grows while streaming and is dropped when blank
   * or opaque (an encrypted payload, see `opaque.ts`). Nothing opaque is ever sent: a streamed part is held back (no
   * message) until its text reads as prose, and the opaque verdict is taken only on a completed part's whole value. The
   * poll sends what is in `messages`, so a message taken out of it could never be corrected in the apps. A part can also
   * turn into a payload after its first words, so what is shown is always `readableReasoning` of the text so far.
   */
  private reasoning(partId: string, text: string | null, done: boolean, ts: number): ChatMessage[] {
    const id = `eve:${partId}`;
    const existing = this.messages.find((m) => m.id === id);
    const streamed = this.streamedReasoning.get(partId) ?? existing?.reasoning ?? '';
    if (!done) {
      const body = streamed + (text ?? '');
      this.streamedReasoning.set(partId, body);
      // Once shown, its stream read as prose: only a payload that follows is still left out.
      if (!existing && mayBeOpaqueReasoning(body)) return [];
      const shown = readableReasoning(body, true);
      if (!shown.trim()) return [];
      if (existing) {
        if (existing.streaming && existing.reasoning === shown) return [];
        existing.reasoning = shown;
        existing.streaming = true;
        return [existing];
      }
      return [this.push({ id, role: 'assistant', text: '', reasoning: shown, ts, streaming: true })];
    }
    this.streamedReasoning.delete(partId);
    const body = text ?? streamed;
    const shown = isOpaqueReasoning(body) ? '' : readableReasoning(body);
    if (existing) {
      delete existing.streaming;
      // A completed value that is a payload (a retry that differs from the stream) does not replace the prose shown.
      if (shown.trim() || !body.trim()) existing.reasoning = shown;
      if (!(existing.reasoning ?? '').trim()) {
        this.messages = this.messages.filter((m) => m !== existing);
        return [];
      }
      return [existing];
    }
    if (!shown.trim()) return [];
    return [this.push({ id, role: 'assistant', text: '', reasoning: shown, ts })];
  }

  private push(m: ChatMessage): ChatMessage {
    if (!(m.ts >= MIN_REAL_TS)) m.ts = Date.now();
    this.messages.push(m);
    if (this.messages.length > config.maxMessagesPerSession) this.messages = this.messages.slice(-config.maxMessagesPerSession);
    return m;
  }
}

/** Reads one eve session's stream from its cursor: whatever is new since the last read. Injected by the runtime. */
export type EveStreamReader = (sessionId: string, workspaceId: string, startIndex: number) => AsyncIterable<EveEvent>;

/** A chat tracker over an eve session, with the Claude tracker's surface (`routes.ts` reads either). */
export class EveTracker {
  readonly sessionId: string;
  readonly workspaceId: string;
  readonly fold = new EveFold();
  lastWriteAt = 0;
  usedAt = 0;
  private nextLine = 0;
  private reading: Promise<ChatMessage[]> | null = null;
  private readonly read: EveStreamReader;

  constructor(sessionId: string, workspaceId: string, read: EveStreamReader) {
    this.sessionId = sessionId;
    this.workspaceId = workspaceId;
    this.read = read;
    // One log line per settled turn, only for a turn that just happened (not a replay of old history).
    this.fold.onTurnUsage = (turnId, u) => {
      if (Date.now() - this.fold.lastEventTs > 5 * 60_000) return;
      console.log(`[eve] usage session=${sessionId} turn=${turnId} input=${u.inputTokens} output=${u.outputTokens} cacheRead=${u.cacheReadTokens} calls=${u.calls}${u.costUsd ? ` cost=$${u.costUsd.toFixed(4)}` : ''}`);
    };
  }

  get messages(): ChatMessage[] {
    return this.fold.messages;
  }
  get sessionTargets() {
    return this.fold.sessionTargets;
  }
  get apiErrors() {
    return this.fold.apiErrors;
  }
  /** Token usage per turn id, for a cost surface. */
  get usage() {
    return this.fold.usage;
  }

  refresh(): Promise<ChatMessage[]> {
    if (!this.reading) this.reading = this.readNew().finally(() => (this.reading = null));
    return this.reading;
  }

  private async readNew(): Promise<ChatMessage[]> {
    const changed = new Map<string, ChatMessage>();
    try {
      for await (const ev of this.read(this.sessionId, this.workspaceId, this.nextLine)) {
        const line = ev.meta?.position?.line;
        if (typeof ev.meta?.next === 'number') this.nextLine = Math.max(this.nextLine, ev.meta.next);
        else if (typeof line === 'number') this.nextLine = Math.max(this.nextLine, line + 1);
        for (const m of this.fold.apply(ev)) changed.set(m.id, m);
        this.lastWriteAt = Date.now();
      }
    } catch (err) {
      // eve not running, or the session is gone: nothing new this time. The next poll reads from the same cursor.
      if (!(err as { quiet?: boolean }).quiet) console.error(`[eve] reading session ${this.sessionId}:`, (err as Error).message);
    }
    return [...changed.values()];
  }
}

const trackers = new Map<string, EveTracker>();

/** The tracker for an eve session, made once and kept (`pruneEveTrackers` drops idle ones). */
export function getEveTracker(sessionId: string, workspaceId: string, read: EveStreamReader): EveTracker {
  let t = trackers.get(sessionId);
  if (!t) {
    t = new EveTracker(sessionId, workspaceId, read);
    trackers.set(sessionId, t);
  }
  t.usedAt = Date.now();
  return t;
}

/** An eve session's tracker if one was made: its messages, for a driver-switch handoff. */
export function peekEveTracker(sessionId: string): EveTracker | undefined {
  return trackers.get(sessionId);
}

export function pruneEveTrackers(now = Date.now(), idleMs = 10 * 60_000) {
  for (const [id, t] of trackers) if (now - t.usedAt > idleMs) trackers.delete(id);
}
