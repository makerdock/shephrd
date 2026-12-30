import type { AttentionCleared, AttentionItem, CardDedupeResult, OpenCardSummary, RequestRecord, ServerEvent } from '@shephrd/shared';
import { SUPERVISOR_ID } from '@shephrd/shared';
import type { Fleet } from '../fleet.ts';
import { getRequest, listChatRequests, newRequest, remember, saveRequest } from './ledger.ts';
import { isSkillApproval, settleSkillDecision } from '../taught-skills/settle.ts';
import { answerRecord, cardId, collectRefs, decisionItem, decisionRecord, matchReply, pendingChat, readAnswer, readDecision, resolveDecision } from './chat-cards.ts';
import { ANSWERED_WINDOW_MS, type CardFacts, type CardPlan, type Explicit, decisionFacts, dedupeResult, itemFacts, planCard, prKeys, prLabel, replaceable } from './card-dedupe.ts';
import { workspaceRepos } from './scope.ts';
import { recordApprovalFromDecision } from './merge-approvals.ts';
import { learnDecision } from '../memory/learn.ts';

/**
 * The I/O half of chat cards (chat-cards.ts is the pure half): record an `answer_question` / `ask_decision` call as a
 * ledger request, and resolve a decision when the user's reply arrives in chat. Used by the headless Workspace agent's
 * tools (agent.ts) and by the plugin's MCP routes (`/api/mcp/answer`, `/api/mcp/decision` in routes.ts).
 */

export interface ChatCardResult extends Partial<Omit<CardDedupeResult, 'card'>> {
  requestId: string;
  /** The "Needs you" card id (`outcome:<id>` for an answer, `ask:<id>` for a decision). */
  card: string;
  refs: number;
  /** A decision for the same work was already up: it was updated instead of adding one. */
  updated?: boolean;
}

// ---- Open cards, before a new one is raised (card-dedupe.ts) ---------------------------------------

/**
 * The live "Needs you" list and its supersede, set by `Attention` (like `prMerged`), so the card tools need no handle
 * on it. Without one (a test with no feed), only the ledger's chat decisions are compared.
 */
export const cardSink: {
  list: ((workspaceId: string) => AttentionItem[]) | null;
  supersede: ((item: AttentionItem, by: { card: string; title: string }) => void) | null;
  resolve: ((workspaceId: string, id: string, reason: string) => AttentionCleared | null) | null;
} = { list: null, supersede: null, resolve: null };

/** Bad `resolve_card` input or no such open card: 400 / 404, the fix is the caller's. */
export class ResolveCardError extends Error {
  status: number;
  constructor(status: number, message: string) {
    super(message);
    this.status = status;
  }
}

/**
 * `resolve_card {card, reason}` (the Workspace agent: its headless tool and `POST /mcp/cards/resolve`): take any open
 * "Needs you" card of its own Workspace off the list (feedback, blocked, delivered, PR or decision cards), with a reason
 * the user reads in the Cleared history. It stays gone until something new happens on it (attention.ts `resolve`).
 * Nothing else changes: a decision's request, a Session, a PR are left as they are.
 */
export function resolveCard(workspaceId: string, body: Record<string, unknown>): { ok: true; card: string; label: string; result: string } {
  const card = typeof body.card === 'string' ? body.card.trim() : '';
  const reason = typeof body.reason === 'string' ? body.reason.trim() : '';
  if (!card) throw new ResolveCardError(400, 'card is required: an open card id from list_open_cards (feedback:…, ask:…, outcome:…, pr:…, done:…)');
  if (!reason) throw new ResolveCardError(400, 'reason is required: one line the user reads, e.g. "Fixed in #246, merged."');
  const entry = cardSink.resolve?.(workspaceId, card, reason) ?? null;
  if (!entry) throw new ResolveCardError(404, `No open card ${card} in this Workspace; list_open_cards shows the open ones`);
  return { ok: true, card, label: entry.label, result: `resolved ${card}: off "Needs you", kept in the Cleared history; it comes back only if something new happens on it` };
}

function lookups(fleet: Fleet, workspaceId: string) {
  const projects = fleet.state.workspaces.find((w) => w.id === workspaceId)?.orchestrators.filter((o) => o.level === 'project') ?? [];
  const byId = (id: string) => projects.find((o) => o.id === id);
  return {
    branchOf: (id: string) => byId(id)?.session?.branch ?? null,
    sessionRequest: (id: string) => byId(id)?.session?.requestId ?? null,
    name: (id: string | null | undefined) => (id ? (byId(id)?.name ?? null) : null),
    isSession: (id: string) => !!byId(id),
  };
}

/** Open decisions (and ones answered in the last two hours) from the ledger, plus every other open card. */
export function openCardFacts(fleet: Fleet, workspaceId: string): { facts: CardFacts[]; items: Map<string, AttentionItem> } {
  const look = lookups(fleet, workspaceId);
  const facts: CardFacts[] = [];
  const now = Date.now();
  for (const r of listChatRequests(workspaceId)) {
    if (r.chat?.kind !== 'decision') continue;
    const answered = !!r.chat.chosen && now - r.updatedAt < ANSWERED_WINDOW_MS;
    if (!pendingChat(r) && !answered) continue;
    const f = decisionFacts(r, look.branchOf);
    // A herdr Workspace agent's own tab is not a Session: its decisions are not "the same Session" as each other.
    f.sessions = f.sessions.filter(look.isSession);
    // A taught skill's approval card is the server's: no agent card may update or supersede it (card-dedupe.ts `locked`).
    if (isSkillApproval(r.id)) f.locked = true;
    facts.push(f);
  }
  const items = new Map<string, AttentionItem>();
  for (const i of cardSink.list?.(workspaceId) ?? []) {
    items.set(i.id, i);
    // Chat cards come from the ledger above; an answer card is the user's own "Got it", never compared.
    if (i.chat) continue;
    facts.push(itemFacts(i, look.sessionRequest, look.branchOf));
  }
  return { facts, items };
}

/** `updates` / `supersedes` from a tool body: card ids, checked loosely (an unknown one becomes a note). */
export function readExplicit(body: Record<string, unknown>): Explicit {
  const id = (v: unknown) => (typeof v === 'string' && v.trim() ? v.trim().slice(0, 300) : null);
  const list = Array.isArray(body.supersedes) ? body.supersedes : typeof body.supersedes === 'string' ? [body.supersedes] : [];
  return { updates: id(body.updates), supersedes: list.map(id).filter((x): x is string => !!x).slice(0, 10) };
}

/**
 * Carry out a plan's supersedes for the new card `by`: a chat decision's request is cancelled with `supersededBy` (a
 * late pick on it is still recorded, chat-cards.ts `matchReply`); every card goes into the Cleared history as
 * "superseded by …" and off the list now.
 */
export function applySupersedes(fleet: Fleet, workspaceId: string, plan: CardPlan, items: Map<string, AttentionItem>, by: { card: string; title: string }) {
  for (const { card } of plan.supersede) {
    let item = items.get(card.card) ?? null;
    if (card.kind === 'decision' && card.requestId) {
      const r = getRequest(card.requestId);
      if (r?.chat?.kind === 'decision' && !r.chat.chosen) {
        r.chat.supersededBy = by.card;
        r.status = 'cancelled';
        saveRequest(r);
        emitRequest(fleet, r);
        item ??= decisionItem(r, workspaceId, { orchestratorId: r.chat.anchor.orchestratorId ?? null, paneId: null });
      }
    }
    if (item) cardSink.supersede?.(item, by);
  }
}

/**
 * Take decisions off "Needs you" as superseded by the card `by`, by request id, whatever the dedupe rules would say:
 * for server code that replaces its own card (a skill's approval when its draft is replaced or re-raised,
 * taught-skills/approval.ts). Same effect as a planned supersede (`applySupersedes`); an answered one is left alone.
 */
export function supersedeRequests(fleet: Fleet, workspaceId: string, requestIds: readonly string[], by: { card: string; title: string }) {
  const ids = [...new Set(requestIds)].filter((id) => `ask:${id}` !== by.card);
  if (!ids.length) return;
  const { items } = openCardFacts(fleet, workspaceId);
  const supersede = ids.map((id) => ({
    card: { card: `ask:${id}`, kind: 'decision', title: '', requestId: id, text: '', prs: [], sessions: [], branches: [], asker: null, at: 0 } satisfies CardFacts,
    why: 'replaced',
  }));
  applySupersedes(fleet, workspaceId, { update: null, supersede, related: [], answered: [], notes: [] }, items, by);
}

/** What an agent sees of the open cards (`list_open_cards`): enough to pass `updates` / `supersedes` on purpose. */
export function openCardSummaries(fleet: Fleet, workspaceId: string): { cards: OpenCardSummary[]; answered: { card: string; question: string; chosen: string }[] } {
  const look = lookups(fleet, workspaceId);
  const { facts, items } = openCardFacts(fleet, workspaceId);
  const cards: OpenCardSummary[] = [];
  const answered: { card: string; question: string; chosen: string }[] = [];
  for (const f of facts) {
    if (f.chosen) {
      answered.push({ card: f.card, question: f.title, chosen: f.chosen });
      continue;
    }
    const i = items.get(f.card);
    const r = f.kind === 'decision' && f.requestId ? getRequest(f.requestId) : null;
    const pane = r?.chat?.anchor.paneId ?? null;
    const owner = i?.orchestratorId ?? r?.chat?.anchor.orchestratorId ?? null;
    cards.push({
      card: f.card,
      kind: i?.kind ?? 'approval',
      title: f.title,
      headline: i?.headline ?? r?.chat?.headline ?? null,
      prs: f.prs.map(prLabel),
      session: look.name(owner),
      requestId: f.requestId,
      choices: r?.chat?.choices?.map((c) => c.label) ?? i?.options.map((o) => o.label) ?? [],
      askedBy: pane ? (pane.startsWith('agent:') || !look.isSession(owner ?? '') ? 'workspace agent' : look.name(owner)) : null,
      at: f.at,
      replaceable: replaceable(f),
    });
  }
  cards.sort((a, b) => b.at - a.at);
  return { cards, answered };
}

async function context(fleet: Fleet, workspaceId: string) {
  // The Supervisor's cards belong to no Workspace: no root, no repo, no Sessions to link.
  if (workspaceId === SUPERVISOR_ID) return { repo: null, sessions: [] as { id: string; name: string }[] };
  const ws = fleet.state.workspaces.find((w) => w.id === workspaceId);
  if (!ws) throw new Error(`Workspace ${workspaceId} is gone`);
  const repo = [...(await workspaceRepos(ws.root))][0] ?? null;
  const sessions = ws.orchestrators.filter((o) => o.level === 'project').map((o) => ({ id: o.id, name: o.name }));
  return { repo, sessions };
}

const emitRequest = (fleet: Fleet, r: RequestRecord) => fleet.emit('event', { type: 'request', request: r } satisfies ServerEvent);

/** `answer_question`: a delivered `answer` request with no Session, and its card. `paneId` is the chat it was written in. */
export async function recordAnswer(fleet: Fleet, workspaceId: string, body: Record<string, unknown>, paneId: string): Promise<ChatCardResult> {
  const input = readAnswer(body);
  const { repo, sessions } = await context(fleet, workspaceId);
  const refs = collectRefs(`${input.question}\n${input.answer}`, input.refs, repo, sessions);
  const r = answerRecord(newRequest(workspaceId, input.question, null), input, refs, { paneId, at: Date.now(), messageId: null });
  saveRequest(r);
  remember({ kind: 'note', ref: r.id, workspaceId, text: `Q: ${input.question}\nA: ${input.answer}` });
  emitRequest(fleet, r);
  return { requestId: r.id, card: cardId(r), refs: refs.length };
}

/**
 * `ask_decision` (and a Session's `report_to_workspace` with `choices`): a request in `review` until the user picks, and
 * its card. The open cards are checked first (card-dedupe.ts): the same question about the same work updates the open
 * decision in place; cards this one covers are superseded; `updates` / `supersedes` in the body say it outright.
 * `requestId`: the Session's own request, when a Session asks (related by "same request").
 * `bind`: called with the card's request id just before it is saved, in the same tick, so server code can tie its own
 * record to the card with no gap in which the card exists untied (a skill's approval, taught-skills/approval.ts).
 * `fresh`: always a new request, never an open decision updated in place: what the user sees under a card id then
 * never changes into this card.
 */
export async function recordDecision(
  fleet: Fleet,
  workspaceId: string,
  body: Record<string, unknown>,
  paneId: string,
  opts: { requestId?: string | null; bind?: (requestId: string) => void; fresh?: boolean } = {},
): Promise<ChatCardResult> {
  const input = readDecision(body);
  const explicit = readExplicit(body);
  const { repo, sessions } = await context(fleet, workspaceId);
  const refs = collectRefs(`${input.question}\n${input.context ?? ''}`, input.refs, repo, sessions);
  // The tab it was asked in (a Session, or a herdr Workspace agent tab), so its card follows that tab (card-targets.ts).
  const asker = paneId.startsWith('agent:') ? null : (fleet.state.workspaces.find((w) => w.id === workspaceId)?.orchestrators.find((o) => o.leadPaneId === paneId)?.id ?? null);
  const look = lookups(fleet, workspaceId);
  const about = [asker, ...refs.filter((x) => x.kind === 'session').map((x) => x.id)].filter((x): x is string => !!x && look.isSession(x));
  const facts: CardFacts = {
    card: '',
    kind: 'decision',
    title: input.question,
    requestId: opts.requestId ?? null,
    text: input.question,
    prs: prKeys(refs),
    sessions: [...new Set(about)],
    branches: about.map(look.branchOf).filter((x): x is string => !!x),
    asker: paneId,
    at: Date.now(),
  };
  const open = openCardFacts(fleet, workspaceId);
  const plan = planCard(facts, open.facts, explicit);
  const existing = !opts.fresh && plan.update?.requestId ? getRequest(plan.update.requestId) : null;
  const r = decisionRecord(existing ?? newRequest(workspaceId, input.question, null), input, refs, { paneId, at: Date.now(), messageId: null, orchestratorId: asker });
  if (existing) r.text = input.question;
  opts.bind?.(r.id);
  saveRequest(r);
  emitRequest(fleet, r);
  if (!existing) plan.update = null;
  applySupersedes(fleet, workspaceId, plan, open.items, { card: cardId(r), title: input.question });
  const { card: _card, ...dedupe } = dedupeResult(plan, cardId(r));
  return { requestId: r.id, card: cardId(r), refs: refs.length, ...(existing ? { updated: true } : {}), ...dedupe };
}

/**
 * A message from the user to an agent's chat (`paneId`: the Workspace agent's, or a Session's): if it answers a pending
 * decision (a quick-reply button under the message or on the card, a Reply to the card, or exactly one of the choices
 * of a decision asked in that chat, typed out), record the pick so the card goes away and the chat's buttons collapse.
 * The message still goes to the agent as typed. Returns the request it resolved, if any.
 *
 * `ownWords`: the message was typed into a Session's own chat (`matchReply`): any reply there answers its open decision.
 */
export function replyToDecision(fleet: Fleet, workspaceId: string, text: string, paneId: string, ownWords = false): string | null {
  // A skill's approval is answered by its card (a tagged message) or its full reply, never a bare "Approve" (`matchReply`).
  const hit = matchReply(text, listChatRequests(workspaceId, 50), paneId, ownWords, (x) => isSkillApproval(x.id));
  if (!hit) return null;
  const r = getRequest(hit.requestId);
  if (!r) return null;
  saveRequest(resolveDecision(r, hit.chosen));
  // A merge pick on a card that names one PR is the user's approval of that PR at its head commit (merge-approvals.ts).
  recordApprovalFromDecision(r);
  // A skill's approval card: the pick publishes or rejects the draft (taught-skills/approval.ts).
  settleSkillDecision(r.id);
  // The user's pick is a durable decision (memory/learn.ts).
  learnDecision(r);
  emitRequest(fleet, r);
  return r.id;
}
