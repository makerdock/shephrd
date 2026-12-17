import type { AckTarget, ChatMessage, MessageAck, ToolCall, WorkspaceAgentState } from '@shephrd/shared';
import { noticeOf, relayOf } from './notice.ts';

/**
 * Acknowledgments for your messages in the Workspace agent's chat (`ChatMessage.ack`). A turn that only calls tools
 * (forwards your message with `send_to_session`, say) writes no text, so without an ack your message looks ignored.
 * Every message you sent gets one, whatever the model writes: `working` while its turn runs, then `done` with what the
 * turn did (`replied`, `sent`, `started`, `noted`), or `error`. Pure: the transcript facts and the agent's live status
 * come in through `AckSources`.
 */

export interface AckSources {
  /** The Workspace agent's live status; it settles only the newest message, whose turn may still be running. */
  live: Pick<WorkspaceAgentState, 'status' | 'error'>;
  /** The Session each `send_to_session` / `spawn_session` call acted on, by tool-use id (`TranscriptTracker`). */
  sessionTargets: ReadonlyMap<string, string>;
  /** Ids of assistant messages that are API errors (`TranscriptTracker.apiErrors`). */
  apiErrors: ReadonlySet<string>;
  /** The name of a tab in this Workspace, or null when the id isn't one of its tabs. Never looks in another Workspace. */
  label: (ref: string) => string | null;
}

/**
 * A message you typed, as opposed to Shephrd's own turns (`[report]`, `[reminder]`, a compaction summary: `user` lines
 * too, carrying a `notice`) and another agent's relay (`relay`).
 */
export function isOwnMessage(m: ChatMessage): boolean {
  return m.role === 'user' && !(m.notice ?? m.relay ?? noticeOf(m.text) ?? relayOf(m.text));
}

const RUNNING: ReadonlySet<WorkspaceAgentState['status']> = new Set(['starting', 'working', 'waiting']);
const SEND = /__send_to_session$/;
const SPAWN = /__spawn_session$/;

/** A string field from a tool call's (possibly trimmed) JSON input: `"session":"wH:tCP"`, `"title":"…"`. */
function inputField(call: ToolCall, key: string): string | null {
  if (call.detail?.kind !== 'mcp' || !call.detail.input) return null;
  const m = call.detail.input.match(new RegExp(`"${key}"\\s*:\\s*"((?:[^"\\\\]|\\\\.)*)"`));
  if (!m) return null;
  try {
    return (JSON.parse(`"${m[1]}"`) as string).trim() || null;
  } catch {
    return m[1]!.trim() || null;
  }
}

function target(call: ToolCall, src: AckSources): AckTarget | null {
  const ref = (call.id && src.sessionTargets.get(call.id)) || (SEND.test(call.name) ? inputField(call, 'session') : null);
  if (ref) return { ref, label: src.label(ref) ?? inputField(call, 'title') ?? ref };
  const title = inputField(call, 'title');
  return title ? { ref: null, label: title } : null;
}

/** The ack of one of your messages, from the messages that follow it up to the next `user` line (`window`). */
export function ackFor(window: ChatMessage[], closed: boolean, src: AckSources): MessageAck {
  const failed = window.find((m) => m.role === 'assistant' && src.apiErrors.has(m.id));
  const replied = window.some((m) => m.role === 'assistant' && !src.apiErrors.has(m.id) && m.text.trim() !== '');
  const calls = window.flatMap((m) => m.tools ?? []).filter((c) => c.state !== 'error');

  // The first Session action decides the kind; its targets are every call of that kind.
  const first = calls.find((c) => SEND.test(c.name) || SPAWN.test(c.name));
  const sameKind = first ? calls.filter((c) => (SEND.test(first.name) ? SEND : SPAWN).test(c.name)) : [];
  const targets: AckTarget[] = [];
  for (const c of sameKind) {
    const t = target(c, src);
    if (t && !targets.some((x) => (x.ref ?? x.label) === (t.ref ?? t.label))) targets.push(t);
  }

  let state: MessageAck['state'];
  let error: string | null = null;
  if (failed) {
    state = 'error';
    error = failed.text.trim().slice(0, 300) || 'The turn failed.';
  } else if (closed) {
    state = 'done';
  } else if (RUNNING.has(src.live.status)) {
    state = 'working';
  } else if (src.live.status === 'error' || src.live.error) {
    state = 'error';
    error = src.live.error ?? 'The Workspace agent stopped with an error.';
  } else {
    state = 'done';
  }

  let kind: MessageAck['kind'];
  if (replied) kind = 'replied';
  else if (first) kind = SEND.test(first.name) ? 'sent' : 'started';
  else kind = state === 'working' ? null : 'noted';

  const ack: MessageAck = { state, kind, targets: kind === 'sent' || kind === 'started' ? targets : [] };
  if (error) ack.error = error;
  return ack;
}

/** The ack of every message you sent, by message id. A message's turn is closed once any later `user` line exists. */
export function deriveAcks(messages: readonly ChatMessage[], src: AckSources): Map<string, MessageAck> {
  const acks = new Map<string, MessageAck>();
  for (let i = 0; i < messages.length; i++) {
    const m = messages[i]!;
    if (!isOwnMessage(m)) continue;
    let end = i + 1;
    while (end < messages.length && messages[end]!.role !== 'user') end++;
    acks.set(m.id, ackFor(messages.slice(i + 1, end), end < messages.length, src));
  }
  return acks;
}

/** `messages` with each of your messages carrying its `ack` (copies; the tracker's own messages are not changed). */
export function withAcks(messages: readonly ChatMessage[], src: AckSources): ChatMessage[] {
  const acks = deriveAcks(messages, src);
  return messages.map((m) => {
    const ack = acks.get(m.id);
    return ack ? { ...m, ack } : m;
  });
}
