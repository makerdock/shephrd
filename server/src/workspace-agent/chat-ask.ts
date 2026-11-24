import type { RequestRecord, ServerEvent } from '@shephrd/shared';
import type { Fleet } from '../fleet.ts';
import { getRequest, listChatRequests, newRequest, remember, saveRequest } from './ledger.ts';
import { answerRecord, cardId, collectRefs, decisionRecord, matchReply, readAnswer, readDecision, resolveDecision, sameDecision } from './chat-cards.ts';
import { workspaceRepos } from './scope.ts';
import { learnDecision } from '../memory/learn.ts';

/**
 * The I/O half of chat cards (chat-cards.ts is the pure half): record an `answer_question` / `ask_decision` call as a
 * ledger request, and resolve a decision when the user's reply arrives in chat. Used by the headless Workspace agent's
 * tools (agent.ts) and by the plugin's MCP routes (`/api/mcp/answer`, `/api/mcp/decision` in routes.ts).
 */

export interface ChatCardResult {
  requestId: string;
  /** The "Needs you" card id (`outcome:<id>` for an answer, `ask:<id>` for a decision). */
  card: string;
  refs: number;
  /** A decision with the same question was already up: it was updated instead of adding one. */
  updated?: boolean;
}

async function context(fleet: Fleet, workspaceId: string) {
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

/** `ask_decision`: a request in `review` until the user picks, and its card. Asking the same question again updates it. */
export async function recordDecision(fleet: Fleet, workspaceId: string, body: Record<string, unknown>, paneId: string): Promise<ChatCardResult> {
  const input = readDecision(body);
  const { repo, sessions } = await context(fleet, workspaceId);
  const refs = collectRefs(`${input.question}\n${input.context ?? ''}`, input.refs, repo, sessions);
  const existing = sameDecision(listChatRequests(workspaceId), input.question);
  // The tab it was asked in (a Session, or a herdr Workspace agent tab), so its card follows that tab (card-targets.ts).
  const asker = paneId.startsWith('agent:') ? null : (fleet.state.workspaces.find((w) => w.id === workspaceId)?.orchestrators.find((o) => o.leadPaneId === paneId)?.id ?? null);
  const r = decisionRecord(existing ?? newRequest(workspaceId, input.question, null), input, refs, { paneId, at: Date.now(), messageId: null, orchestratorId: asker });
  saveRequest(r);
  emitRequest(fleet, r);
  return { requestId: r.id, card: cardId(r), refs: refs.length, ...(existing ? { updated: true } : {}) };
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
  const hit = matchReply(text, listChatRequests(workspaceId, 50), paneId, ownWords);
  if (!hit) return null;
  const r = getRequest(hit.requestId);
  if (!r) return null;
  saveRequest(resolveDecision(r, hit.chosen));
  // The user's pick is a durable decision (memory/learn.ts).
  learnDecision(r);
  emitRequest(fleet, r);
  return r.id;
}
