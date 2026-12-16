import type { ChatMessage, ChatNotice, ChatRelay } from '@shephrd/shared';

/**
 * Shephrd's own turns in a chat: the `[report]` and `[reminder]` messages the Workspace agent's inbox gets
 * (`WorkspaceAgent.report`), the `[shephrd]` prompts typed into a Session (scheduled runs, alignment interviews), and a
 * context compaction's continuation summary, which all land in a transcript as user turns. Parsed once here into `ChatMessage.notice`, so
 * the Mac and the iPhone fold the same turns into the same one-line row and never show the raw text as your bubble.
 *
 * Reports come in these shapes (routes.ts `report_to_workspace`, reports.ts facts, attention.ts, outcomes.ts):
 * - `"Name" (wH:t1) reports [started]: Started on … (request req_1)`
 * - `Session "Name" (branch) [wH:t1] is blocked, waiting on a decision. Last message: …`
 * - `New Session opened: Session "Name" (branch) [wH:t1], unknown.`
 * - `3 updates:\n- <fact>\n- <fact>`
 * - free text (a routine's output, a decision the user made).
 * Reminders: `<title>: <task>` with an optional ` (about "<Session>" [<id>])` (reminders.ts, routines.ts).
 */

/**
 * The tags Shephrd puts on the turns it writes into an agent's conversation. Every sender builds its text with
 * `systemTurn` (WorkspaceAgent.report, the calendar scheduler, alignment interviews, the Workspace agent's relays), so
 * the tag is set where the turn is sent; the parse below reads it back, and is the fallback for history.
 */
export type SystemTag = 'report' | 'reminder' | 'shephrd' | 'from the Workspace agent' | 'from the Supervisor' | 'prodwatch';

/** `[tag] body`: a turn Shephrd writes into an agent's conversation, tagged so both apps show it as a chip. */
export function systemTurn(tag: SystemTag, body: string): string {
  return `[${tag}] ${body}`;
}

/**
 * The tags that make a notice. `[from the Workspace agent]` is tagged by `systemTurn` too, but is not a notice: in a
 * Session's chat it is the instruction the Session works from, so it is a relay (`relayOf`), drawn as a message block.
 */
const TAG = /^\[(report|reminder|shephrd|from the Supervisor|prodwatch)\]\s*/;
const SUPERVISOR_TAG = /^\s*\[from the Supervisor\]\s*/i;

/**
 * A user's own text with any leading `[from the Supervisor]` taken off (repeatedly, any case). That tag is the
 * Supervisor tool's alone (`WorkspaceAgent.instruct`): the user routes call this so typed text can never wear it, and a
 * tagged message from the user reaches the agent as plain text it must not treat as the Supervisor's.
 */
export function stripSupervisorTag(text: string): string {
  let out = text;
  for (let next = out.replace(SUPERVISOR_TAG, ''); next !== out; next = out.replace(SUPERVISOR_TAG, '')) out = next;
  return out;
}
/**
 * Claude Code's continuation summary after a context compaction. Its transcript line carries `isCompactSummary: true`
 * (claude.ts passes that explicitly); this prefix is the fallback for other readers and older lines.
 */
export const COMPACTION_PREFIX = 'This session is being continued from a previous conversation';
/** A herdr tab id: `w13P:t1B`. */
const TAB_ID = /\bw[A-Za-z0-9]+:t[A-Za-z0-9]+\b/;
/** `Session "Name"` / `Project "Name"` / `"Name"`, then any `(…)` / `[…]` groups (branch, tab id) right after it. */
const SUBJECT = /^(?:New Session opened:\s*)?(?:(?:Session|Project)\s+)?"([^"]+)"((?:\s*(?:\([^)]*\)|\[[^\]]*\]))*)[\s,:]*/;
/** `reports [started]: ` after the subject (`report_to_workspace`). */
const REPORTS = /^reports \[([^\]]*)\]:\s*/;
const ABOUT = /\s*\(about\s+"([^"]+)"\s*\[([^\]]+)\]\)/;
const MAX_SUMMARY = 240;

/** The first line, up to its first sentence end, without a trailing period. */
function firstSentence(s: string): string {
  const line = (s.split('\n').find((l) => l.trim()) ?? '').trim();
  const end = line.indexOf('. ');
  const out = end >= 0 ? line.slice(0, end) : line.endsWith('.') ? line.slice(0, -1) : line;
  return out.length > MAX_SUMMARY ? `${out.slice(0, MAX_SUMMARY - 1)}…` : out;
}

function report(body: string): ChatNotice {
  const notice: ChatNotice = { kind: 'report', summary: '', body };
  // A batch: "3 updates:" says nothing, so the row reads its first fact.
  const batch = body.match(/^(\d+) updates:\s*\n\s*-\s*/);
  const head = batch ? body.slice(batch[0].length) : body;
  const m = head.match(SUBJECT);
  let rest = head;
  if (m) {
    notice.name = m[1]!;
    const id = m[2]?.match(TAB_ID)?.[0];
    if (id) notice.tabId = id;
    rest = head.slice(m[0].length);
    const status = rest.match(REPORTS);
    if (status) rest = `${status[1]}: ${rest.slice(status[0].length)}`;
  } else {
    const id = head.match(TAB_ID)?.[0];
    if (id) notice.tabId = id;
  }
  // The request id is for the agent; the row doesn't need it.
  const summary = firstSentence(rest).replace(/\s*\(request [\w-]+\)$/, '');
  notice.summary = batch ? `${batch[1]} updates · ${summary}` : summary;
  return notice;
}

function reminder(raw: string): ChatNotice {
  let body = raw;
  const notice: ChatNotice = { kind: 'reminder', summary: '', body: raw, title: 'Reminder' };
  const about = body.match(ABOUT);
  if (about) {
    notice.name = about[1]!;
    notice.tabId = about[2]!.trim();
    body = body.replace(ABOUT, '').trim();
  }
  const firstLine = body.split('\n')[0] ?? '';
  const colon = firstLine.indexOf(': ') >= 0 ? firstLine.indexOf(': ') : firstLine.endsWith(':') ? firstLine.length - 1 : -1;
  let task = body;
  if (colon >= 0) {
    const title = firstLine.slice(0, colon).trim();
    if (title) notice.title = title;
    task = body.slice(colon + 1).trim();
  }
  const summary = (task.split('\n')[0] ?? '').trim();
  notice.summary = summary.length > MAX_SUMMARY ? `${summary.slice(0, MAX_SUMMARY - 1)}…` : summary;
  return notice;
}

/** `[from the Supervisor] …`: the user's Supervisor relaying intent. The chip's summary is the first sentence of the instruction, without its request id. */
function supervisor(body: string): ChatNotice {
  const text = body.replace(/\s*\(request [\w-]+\)\s*$/, '');
  return { kind: 'supervisor', summary: firstSentence(text), body, title: 'From the Supervisor' };
}

/** A context compaction's continuation summary: the chip reads "Context compacted"; opened, the whole summary. */
function compaction(text: string): ChatNotice {
  return { kind: 'compaction', summary: 'Context compacted', body: text.trim() };
}

/**
 * `[shephrd] …`: a scheduled run or review, an alignment interview's protocol or a relayed answer. The title is the
 * first line up to its colon ("Scheduled run “Nightly QA”"), the summary the rest of that line.
 */
function shephrd(body: string): ChatNotice {
  const first = (body.split('\n')[0] ?? '').trim();
  const colon = first.indexOf(':');
  const title = (colon > 0 ? first.slice(0, colon) : first).trim();
  const rest = colon > 0 ? first.slice(colon + 1).trim() : '';
  const notice: ChatNotice = { kind: 'shephrd', summary: rest.length > MAX_SUMMARY ? `${rest.slice(0, MAX_SUMMARY - 1)}…` : rest, body };
  if (title) notice.title = title.length > MAX_SUMMARY ? `${title.slice(0, MAX_SUMMARY - 1)}…` : title;
  return notice;
}

/**
 * The notice for a user turn's text, or undefined for one you typed. `compacted` is the transcript's own flag for a
 * compaction summary (Claude Code's `isCompactSummary`); without it the summary is known by its opening words.
 */
export function noticeOf(text: string, compacted = false): ChatNotice | undefined {
  if (compacted || text.startsWith(COMPACTION_PREFIX)) return compaction(text);
  const tag = text.match(TAG);
  if (!tag) return undefined;
  const body = text.slice(tag[0].length).trim();
  switch (tag[1]) {
    case 'reminder':
      return reminder(body);
    case 'shephrd':
      return shephrd(body);
    case 'from the Supervisor':
      return supervisor(body);
    default:
      return report(body);
  }
}

/** `[from the Workspace agent] …`: the Workspace agent's relay into a Session (`sendToSession`, `/mcp/message`, a reopen). */
const RELAY_WORKSPACE = /^\[from the Workspace agent\]\s*/;
/** `[shephrd] Message from your Project agent: …`: a Project agent's message to its Worker (hierarchy/worker-control.ts). */
const RELAY_PROJECT = /^\[shephrd\]\s*Message from your Project agent:\s*/;

/**
 * The relay for a user turn's text: a message another agent sent this one, or undefined. The tag stays in what the
 * agent reads (the skills key on it); the apps get the sender and the body without it (`ChatMessage.relay`).
 */
export function relayOf(text: string): ChatRelay | undefined {
  const ws = text.match(RELAY_WORKSPACE);
  if (ws) return { from: 'workspace-agent', body: text.slice(ws[0].length).trim() };
  const project = text.match(RELAY_PROJECT);
  if (project) return { from: 'project-agent', body: text.slice(project[0].length).trim() };
  return undefined;
}

/**
 * `msg` with its `notice` set when it is a user turn Shephrd wrote, or its `relay` when another agent sent it (a relay
 * wins over the `[shephrd]` notice its tag would make). Messages of other roles pass through untouched.
 */
export function withNotice<T extends ChatMessage>(msg: T, compacted = false): T {
  if (msg.role !== 'user') return msg;
  const relay = compacted ? undefined : relayOf(msg.text);
  if (relay) return { ...msg, relay };
  const notice = noticeOf(msg.text, compacted);
  return notice ? { ...msg, notice } : msg;
}

/**
 * Whether a user turn is the user talking: not a notice Shephrd wrote (`[report]`, `[reminder]`, `[shephrd]`), not the
 * Workspace agent's `[from the Workspace agent]` relay, not a compaction summary. Auto-close reads this.
 */
export function typedByUser(text: string): boolean {
  return !noticeOf(text) && !relayOf(text);
}
