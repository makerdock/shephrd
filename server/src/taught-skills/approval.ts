import type { Fleet } from '../fleet.ts';
import { recordDecision, supersedeRequests } from '../workspace-agent/chat-ask.ts';
import { approvalCard } from './settle.ts';
import { setApprovalRequest, type SkillVersion } from './store.ts';

/**
 * Approval of a skill's later versions through a "Needs you" card (`ask_decision`'s machinery: chat-ask.ts), never a
 * chat question. `requestApproval` raises the card; the user's pick arrives as a chat reply to the Workspace agent
 * (`replyToDecision`), which calls `settleSkillDecision` (settle.ts) so the draft is published or rejected by the server itself,
 * not by whatever the model does next. The Skills page's buttons call approve/reject directly (routes.ts) and
 * `closeCard` marks the card done.
 *
 * The agent that drafted the skill must not be able to approve it, so the card is the server's own from the moment it
 * exists: it is tied to the draft before it is saved (`bind`), which locks it against the agent's card tools
 * (`ask_decision` with `updates` / `supersedes`, and the same-question rules: `isSkillApproval`, settle.ts), and the
 * pick is honoured only while the card still reads as that draft's approval (`settleSkillDecision`).
 */

/**
 * Raise (or re-raise) the approval card for a draft and remember its request on the version.
 *
 * Every earlier card that stood for this skill is taken off "Needs you" as superseded by the new one: `replaced` (the
 * cards of older drafts this draft replaced, from `saveVersion`) and this draft's own earlier card when it is raised
 * again. A late pick on one of those publishes nothing: it is no longer any draft's `approvalRequest`.
 */
export async function requestApproval(fleet: Fleet, workspaceId: string, draft: SkillVersion, replaced: readonly string[] = []): Promise<string> {
  const card = approvalCard(draft);
  const earlier = [...replaced, ...(draft.approvalRequest ? [draft.approvalRequest] : [])];
  const res = await recordDecision(fleet, workspaceId, card, `agent:${workspaceId}`, {
    // Never an open card updated in place: a card the user already has on screen must not turn into this approval.
    fresh: true,
    bind: (requestId) => setApprovalRequest(draft.scope, draft.name, draft.version, requestId),
  });
  supersedeRequests(fleet, workspaceId, earlier, { card: res.card, title: card.question });
  return res.requestId;
}
