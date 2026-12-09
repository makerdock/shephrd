import type { AttentionItem, ChatAnchor, ChatCard, ChatChoice, ChatMessage, ChatRef, MessageDecision, RequestRecord } from '@shephrd/shared';
import { OutcomeError } from './outcomes.ts';
import { readHeadline } from './card-text.ts';

/**
 * Chat cards: the questions the Workspace agent answers and the decisions it asks for in its own chat, tracked like any
 * other request so they don't scroll away (`ChatCard` in packages/shared).
 *
 * - `answer_question {question, answer, refs?}` records a ledger request with outcome `answer`, delivered at once, with
 *   no Session. Its "Needs you" card is the usual answer card: the question as the title, the answer as the summary,
 *   chips for the PRs, Sessions and artifacts it mentions, and a link back to the message. "Got it" archives it.
 *   Every answer is its own card, even when several are written close together: they are separate questions, each read
 *   and acknowledged on its own.
 * - `ask_decision {question, context?, choices?, refs?}` records a request in `review`. Its card reuses the `approval`
 *   kind (id `ask:<requestId>`) with the choices as quick-reply buttons. A button sends its reply as a chat message
 *   tagged with the card id (the Reply format, `Re: <title> (approval ask:<id>) — <text>`), so the iPhone needs no new
 *   route. The server resolves the card when that message arrives (`matchReply`), and also when an untagged message is
 *   exactly one of the choices ("merge"). `update_request` to done or cancelled also clears it.
 * - A Session's `report_to_workspace {…, choices}` records the same kind of decision, anchored on the Session's pane:
 *   its buttons answer the Session, not the Workspace agent.
 * - Before a decision is recorded, the open cards are checked for the same work (card-dedupe.ts): the same question
 *   updates its card in place, a card the new one covers is superseded (`ChatCard.supersededBy`, kept in the Cleared
 *   history). A superseded card's pick, if one still arrives, is recorded on it (`matchReply`), never dropped.
 * - The message that asked a decision carries it (`ChatMessage.decision`, `withDecisions`), so the chat shows the
 *   choices as buttons under the bubble, collapsed to the pick once it is made (in chat or on the card).
 *
 * Pure apart from the types. `attention.ts` builds the cards, and `routes.ts` / `agent.ts` do the I/O.
 */

const MAX_REFS = 8;
const MAX_CHOICES = 4;

const str = (v: unknown, max: number): string | null => (typeof v === 'string' && v.trim() ? v.trim().slice(0, max) : null);

/** `refs` from a tool call, checked. Unknown kinds and refs with nothing to open are dropped, not refused. */
export function readRefs(v: unknown): ChatRef[] {
  if (!Array.isArray(v)) return [];
  const out: ChatRef[] = [];
  for (const x of v.slice(0, MAX_REFS * 2)) {
    if (!x || typeof x !== 'object') continue;
    const o = x as Record<string, unknown>;
    const kind = o.kind;
    if (kind !== 'pr' && kind !== 'session' && kind !== 'artifact' && kind !== 'link') continue;
    const url = str(o.url, 2000);
    const id = str(o.id, 200);
    if (url && !/^https?:\/\//i.test(url)) continue;
    if ((kind === 'pr' || kind === 'link') && !url) continue;
    if ((kind === 'session' || kind === 'artifact') && !id) continue;
    out.push({ kind, label: str(o.label, 200) ?? id ?? url!, url, id });
  }
  return out;
}

export interface AnswerInput {
  question: string;
  answer: string;
  refs: ChatRef[];
}

export interface DecisionInput {
  question: string;
  context: string | null;
  /** The card's short text (`headline`, ≤ 140 chars), when the agent wrote one. */
  headline: string | null;
  choices: ChatChoice[];
  refs: ChatRef[];
}

/** An `answer_question` body, checked. Throws `OutcomeError(400)` with what to fix (the agent reads it as the tool result). */
export function readAnswer(body: Record<string, unknown>): AnswerInput {
  const question = str(body.question, 500);
  const answer = str(body.answer, 4000);
  if (!question) throw new OutcomeError(400, 'question is required: the user\'s question in their words, in a line');
  if (!answer) throw new OutcomeError(400, 'answer is required: the answer in a few plain sentences');
  return { question, answer, refs: readRefs(body.refs) };
}

/**
 * An `ask_decision` body (or a report's `choices`), checked. The recommended choice (the first one marked) goes first;
 * then choices get keys `c1`, `c2`… in order.
 */
export function readDecision(body: Record<string, unknown>): DecisionInput {
  const question = str(body.question, 500);
  if (!question) throw new OutcomeError(400, 'question is required: what the user has to decide, in a line ("Merge #24?")');
  const raw = Array.isArray(body.choices) ? body.choices : [];
  if (raw.length > MAX_CHOICES) throw new OutcomeError(400, `At most ${MAX_CHOICES} choices; leave choices empty when the answer is open-ended.`);
  const choices: ChatChoice[] = [];
  for (const c of raw) {
    const o = (c && typeof c === 'object' ? c : { label: c }) as Record<string, unknown>;
    const label = str(o.label, 60);
    if (!label) throw new OutcomeError(400, 'every choice needs a label ("Merge", "Not now")');
    if (choices.some((x) => norm(x.label) === norm(label))) continue;
    const recommended = o.recommended === true && !choices.some((x) => x.recommended);
    const choice: ChatChoice = { key: '', label, reply: str(o.reply, 500), description: str(o.description, 200), ...(recommended ? { recommended: true } : {}) };
    if (recommended) choices.unshift(choice);
    else choices.push(choice);
  }
  choices.forEach((c, i) => (c.key = `c${i + 1}`));
  return { question, context: str(body.context, 1000), headline: readHeadline(body.headline), choices, refs: readRefs(body.refs) };
}

// ---- Refs ----------------------------------------------------------------------------------

const PR_URL = /https:\/\/github\.com\/([\w.-]+)\/([\w.-]+)\/pull\/(\d+)/g;
const ARTIFACT_ID = /\bart-[0-9a-f]{6,32}\b/g;
/** `#24`, `PR 24`, `PR #24`, but not `#24a` or an issue anchor in a URL. */
const PR_NUMBER = /(?:^|[\s(,])(?:PRs?\s*)?#(\d{1,6})\b/gi;

/**
 * The refs an answer mentions, after the ones the agent passed: PR URLs, `#24` style PR numbers (in the Workspace's
 * repo, `repo` = `owner/repo`), artifact ids, and the names of the Workspace's Sessions. Deduped, at most `MAX_REFS`.
 */
export function collectRefs(text: string, given: ChatRef[], repo: string | null, sessions: readonly { id: string; name: string }[]): ChatRef[] {
  const out: ChatRef[] = [];
  const seen = new Set<string>();
  const add = (r: ChatRef) => {
    const key = `${r.kind}:${(r.url ?? r.id ?? '').toLowerCase()}`;
    if (seen.has(key) || out.length >= MAX_REFS) return;
    seen.add(key);
    out.push(r);
  };
  for (const r of given) add(r);
  for (const m of text.matchAll(PR_URL)) add({ kind: 'pr', label: `#${m[3]}`, url: m[0] });
  if (repo) {
    for (const m of text.matchAll(PR_NUMBER)) add({ kind: 'pr', label: `#${m[1]}`, url: `https://github.com/${repo}/pull/${m[1]}` });
  }
  for (const m of text.matchAll(ARTIFACT_ID)) add({ kind: 'artifact', label: m[0], id: m[0] });
  const lower = text.toLowerCase();
  for (const s of sessions) {
    if (s.name.trim().length < 4) continue;
    if (lower.includes(s.name.toLowerCase())) add({ kind: 'session', label: s.name, id: s.id });
  }
  return out;
}

// ---- Records -------------------------------------------------------------------------------

/** The ledger request for an answer: outcome `answer`, delivered now, no Session. */
export function answerRecord(base: RequestRecord, input: AnswerInput, refs: ChatRef[], anchor: ChatAnchor, now = Date.now()): RequestRecord {
  base.outcome = 'answer';
  base.status = 'done';
  base.delivery = { outcome: 'answer', summary: input.answer, orchestratorId: null, deliveredAt: now };
  base.decision = null;
  base.chat = { kind: 'answer', question: input.question, refs, anchor };
  return base;
}

/** The ledger request for a decision: in `review` until the user picks. No outcome (no Session delivers it). */
export function decisionRecord(base: RequestRecord, input: DecisionInput, refs: ChatRef[], anchor: ChatAnchor): RequestRecord {
  base.status = 'review';
  base.chat = { kind: 'decision', question: input.question, refs, anchor, choices: input.choices, context: input.context, headline: input.headline, chosen: null };
  return base;
}

/** Whether a chat request still has a card up. */
export function pendingChat(r: RequestRecord): boolean {
  const c = r.chat;
  if (!c || r.status === 'cancelled') return false;
  if (c.kind === 'answer') return !!r.delivery && !r.decision;
  return !c.chosen && r.status === 'review';
}

/** A pending decision with the same question as `question`: asking again updates that card instead of adding one. */
export function sameDecision(pending: readonly RequestRecord[], question: string): RequestRecord | null {
  return pending.find((r) => r.chat?.kind === 'decision' && pendingChat(r) && norm(r.chat.question) === norm(question)) ?? null;
}

// ---- Cards ---------------------------------------------------------------------------------

const at = (r: RequestRecord) => r.chat?.anchor.at ?? r.createdAt;

/** The orchestrator a chat card belongs to: a herdr Workspace agent's tab, or none for the headless one. */
type Owner = { orchestratorId: string | null; paneId: string | null };

/** An answer's card (`outcome:<requestId>`): one per answer, never folded with another, so each has its own Got it. */
export function answerItem(r: RequestRecord, workspaceId: string, owner: Owner = { orchestratorId: null, paneId: null }): AttentionItem {
  return {
    id: `outcome:${r.id}`,
    workspaceId,
    kind: 'answer',
    title: r.chat!.question,
    summary: r.delivery!.summary,
    at: at(r),
    ...owner,
    requestId: r.id,
    pr: null,
    options: [],
    actions: ['acknowledge', 'dismiss'],
    delivery: r.delivery,
    chat: r.chat,
  };
}

/** A decision's card: an `approval` with the choices as options (answered by a tagged chat message, not the approval route). */
export function decisionItem(r: RequestRecord, workspaceId: string, owner: Owner = { orchestratorId: null, paneId: null }): AttentionItem {
  const c = r.chat!;
  return {
    id: `ask:${r.id}`,
    workspaceId,
    kind: 'approval',
    title: c.question,
    summary: c.context ?? '',
    at: c.anchor.at,
    ...owner,
    requestId: r.id,
    pr: null,
    options: (c.choices ?? []).map((x) => ({ key: x.key, label: x.label, description: x.description ?? null })),
    actions: ['answer', 'dismiss'],
    chat: c,
  };
}

// ---- Replies -------------------------------------------------------------------------------

/** Lowercase, no punctuation, single spaces: how a typed reply is compared to a choice. */
export function norm(s: string): string {
  return s
    .toLowerCase()
    .replace(/[^\p{L}\p{N}#]+/gu, ' ')
    .trim();
}

/** The tag a card's Reply puts in a chat message: `(approval ask:<requestId>) — <text>` (the app's `replyText`). */
const TAGGED = /\((?:approval|answer) ask:(req_[\w-]+)\)\s*[—-]\s*([\s\S]*)$/;

/**
 * Which pending decision a chat message from the user answers, and with what:
 * - a message tagged with a decision's card id answers that one: the choice whose label or reply it is, else its text;
 * - an untagged message that is exactly one choice's label or reply ("merge", "Not now.") answers the newest pending
 *   decision that has that choice, among those asked in the chat it was sent to (`paneId`, when given): "merge" to
 *   the Workspace agent never answers a Session's question.
 * - with `ownWords` (a message typed into a Session's own chat, `paneId` its Lead), any other message answers the
 *   newest decision that Session asked, as `reply`: you answered it in your own words, so its card goes. The
 *   Workspace agent's chat never does this: you talk to it about everything.
 * Anything else answers nothing: the agent reads it and can `update_request` the decision itself.
 *
 * `replyOnly`: decisions an untagged message answers only with a choice's full `reply`, never its bare label (a taught
 * skill's approval: a plain "Approve" typed in chat may be about something else the agent asked, so it must not publish
 * a skill). A tagged message, which names the card, still answers them by label.
 */
export function matchReply(
  text: string,
  pending: readonly RequestRecord[],
  paneId?: string,
  ownWords = false,
  replyOnly?: (r: RequestRecord) => boolean,
): { requestId: string; chosen: string } | null {
  const decisions = pending.filter((r) => r.chat?.kind === 'decision' && pendingChat(r));
  const pick = (r: RequestRecord, said: string, byLabel = true): string | null => {
    const n = norm(said);
    return r.chat!.choices?.find((c) => (byLabel && norm(c.label) === n) || (c.reply && norm(c.reply) === n))?.key ?? null;
  };
  const tagged = TAGGED.exec(text);
  if (tagged) {
    // A pick on a card that was superseded after the user saw it (card-dedupe.ts) is still theirs: recorded, not dropped.
    const r = decisions.find((x) => x.id === tagged[1]) ?? pending.find((x) => x.id === tagged[1] && supersededOpen(x));
    if (!r) return null;
    return { requestId: r.id, chosen: pick(r, tagged[2]!) ?? 'reply' };
  }
  const newestFirst = decisions.filter((r) => !paneId || r.chat!.anchor.paneId === paneId).sort((a, b) => at(b) - at(a));
  for (const r of newestFirst) {
    const key = pick(r, text, !replyOnly?.(r));
    if (key) return { requestId: r.id, chosen: key };
  }
  if (ownWords && paneId && !paneId.startsWith('agent:') && newestFirst[0] && text.trim()) return { requestId: newestFirst[0].id, chosen: 'reply' };
  return null;
}

/** A decision another card superseded (card-dedupe.ts) that nobody has picked on yet: a late pick for it still counts. */
export function supersededOpen(r: RequestRecord): boolean {
  return r.chat?.kind === 'decision' && !!r.chat.supersededBy && !r.chat.chosen;
}

/** Record the user's pick on a decision's request. */
export function resolveDecision(r: RequestRecord, chosen: string): RequestRecord {
  if (r.chat?.kind !== 'decision') return r;
  r.chat.chosen = chosen;
  if (r.status !== 'cancelled') r.status = 'done';
  return r;
}

// ---- The message to link back to --------------------------------------------------------------

const CARD_TOOL = /answer_question|ask_decision|report_to_workspace/;

/**
 * The transcript message a card links back to: the agent's message holding the `answer_question` / `ask_decision`
 * (or, for a Session's decision, `report_to_workspace`) call closest to `at`. That call is written down with the answer
 * around it. Null until the transcript has it.
 */
export function anchorMessage(messages: readonly ChatMessage[], anchorAt: number): string | null {
  let best: { id: string; d: number } | null = null;
  for (const m of messages) {
    if (m.role !== 'assistant' || !m.tools?.some((t) => CARD_TOOL.test(t.name))) continue;
    const d = Math.abs(m.ts - anchorAt);
    if (d > 5 * 60_000) continue;
    if (!best || d < best.d) best = { id: m.id, d };
  }
  return best?.id ?? null;
}

/** What the chat shows under a decision's message: its choices, and the pick once there is one. */
export function messageDecision(r: RequestRecord): MessageDecision | null {
  const c = r.chat;
  if (c?.kind !== 'decision') return null;
  return { requestId: r.id, card: `ask:${r.id}`, question: c.question, choices: c.choices ?? [], chosen: c.chosen ?? null, open: pendingChat(r) };
}

/**
 * A chat's messages with the decisions asked in it attached to the message that asked each one (`ChatMessage.decision`).
 * `decisions` are the ledger's decisions anchored on this chat's pane. A decision with no choices adds nothing (the
 * user answers in their own words). Returns the same array when nothing attaches, and calls `found` for each anchor
 * it had to look up, so the caller can save it.
 */
export function withDecisions(messages: ChatMessage[], decisions: readonly RequestRecord[], found?: (r: RequestRecord, messageId: string) => void): ChatMessage[] {
  const byMessage = new Map<string, MessageDecision>();
  for (const r of decisions) {
    const d = messageDecision(r);
    if (!d || !d.choices.length) continue;
    const a = r.chat!.anchor;
    let id = a.messageId && messages.some((m) => m.id === a.messageId) ? a.messageId : null;
    if (!id && !a.messageId) {
      id = anchorMessage(messages, a.at);
      if (id) found?.(r, id);
    }
    // Two asks in one message: the newer one shows.
    if (id && !byMessage.has(id)) byMessage.set(id, d);
  }
  if (!byMessage.size) return messages;
  return messages.map((m) => {
    const d = byMessage.get(m.id);
    return d ? { ...m, decision: d } : m;
  });
}

/** The kind of card a chat request has, for the agent's tool result. */
export function cardId(r: RequestRecord): string {
  return r.chat?.kind === 'decision' ? `ask:${r.id}` : `outcome:${r.id}`;
}

export type { ChatCard };
