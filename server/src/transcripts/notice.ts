import type { ChatMessage, ChatNotice } from '@shephrd/shared';

/**
 * Shephrd's own turns in a chat: the `[report]` and `[reminder]` messages the Workspace agent's inbox gets
 * (`WorkspaceAgent.report`), which land in its transcript as user turns. Parsed once here into `ChatMessage.notice`, so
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

const TAG = /^\[(report|reminder)\]\s*/;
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

/** The notice for a turn's text, or undefined for anything that isn't a `[report]` / `[reminder]`. */
export function noticeOf(text: string): ChatNotice | undefined {
  const tag = text.match(TAG);
  if (!tag) return undefined;
  const body = text.slice(tag[0].length).trim();
  return tag[1] === 'reminder' ? reminder(body) : report(body);
}

/** `msg` with its `notice` set when it is a user turn Shephrd wrote. Messages of other roles pass through untouched. */
export function withNotice<T extends ChatMessage>(msg: T): T {
  if (msg.role !== 'user') return msg;
  const notice = noticeOf(msg.text);
  return notice ? { ...msg, notice } : msg;
}
