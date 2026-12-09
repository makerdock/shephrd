import { getRequest } from '../workspace-agent/ledger.ts';
import { approveVersion, draftForRequest, rejectVersion, type SkillVersion } from './store.ts';

const APPROVE = 'Approve';
const REJECT = 'Reject';

/**
 * The approval card of a draft, exactly as `requestApproval` (approval.ts) raises it. It is a function of the draft
 * alone (skill name, version, description, body), so `settleSkillDecision` can check that the card the user picked on
 * still is this one.
 */
export function approvalCard(draft: SkillVersion) {
  const tag = `${draft.name} v${draft.version}`;
  return {
    question: `Approve the new version of the skill "${draft.name}" (v${draft.version})?`,
    headline: `New version of the "${draft.name}" skill (v${draft.version}) is waiting for your OK; the current one stays in force until you approve.`,
    context: `${draft.description}\n\n${draft.body.slice(0, 600)}${draft.body.length > 600 ? '…' : ''}`,
    choices: [
      { label: APPROVE, reply: `Approve skill ${tag}`, recommended: true },
      { label: REJECT, reply: `Reject skill ${tag}` },
    ],
  };
}

/**
 * Whether `requestId` is the open approval card of a draft still waiting. Such a card is the server's own: no agent
 * card updates or supersedes it (chat-ask.ts `openCardFacts` → card-dedupe.ts `locked`), and a bare "Approve" typed in
 * chat does not answer it (chat-cards.ts `matchReply` `replyOnly`).
 */
export function isSkillApproval(requestId: string): boolean {
  return !!draftForRequest(requestId);
}

/**
 * A decision on `requestId` was picked (`chosenKey` is the choice key, or `reply`). If it is a skill's approval card,
 * publish or reject that draft. Returns what happened, or null when the request is not a skill approval or the pick was
 * free text (the draft stays pending).
 *
 * The pick counts only when the card still is the approval of that very draft: asked in the draft's own Workspace from
 * its agent's chat, with the question and the two choices `approvalCard` writes for this skill name and version. A
 * card whose text or choices were changed after it was raised (which the lock above already refuses) settles nothing,
 * whatever the picked button is called.
 */
export function settleSkillDecision(requestId: string): { skill: SkillVersion; approved: boolean } | null {
  const draft = draftForRequest(requestId);
  if (!draft) return null;
  const r = getRequest(requestId);
  const chat = r?.chat;
  if (!r || chat?.kind !== 'decision' || !chat.chosen) return null;
  if (r.workspaceId !== draft.scope || chat.anchor.paneId !== `agent:${draft.scope}`) return null;
  const card = approvalCard(draft);
  const choices = chat.choices ?? [];
  const intact =
    chat.question === card.question &&
    choices.length === card.choices.length &&
    card.choices.every((c, i) => choices[i]!.label === c.label && choices[i]!.reply === c.reply);
  if (!intact) return null;
  const reply = choices.find((c) => c.key === chat.chosen)?.reply;
  if (reply === card.choices[0]!.reply) return { skill: approveVersion(draft.scope, draft.name, draft.version, 'user'), approved: true };
  if (reply === card.choices[1]!.reply) return { skill: rejectVersion(draft.scope, draft.name, draft.version), approved: false };
  return null;
}
