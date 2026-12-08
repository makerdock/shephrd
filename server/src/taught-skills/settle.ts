import { getRequest } from '../workspace-agent/ledger.ts';
import { approveVersion, draftForRequest, rejectVersion, type SkillVersion } from './store.ts';

const APPROVE = 'Approve';
const REJECT = 'Reject';

/**
 * A decision on `requestId` was picked (`chosenKey` is the choice key, or `reply`). If it is a skill's approval card,
 * publish or reject that draft. Returns what happened, or null when the request is not a skill approval or the pick was
 * free text (the draft stays pending).
 */
export function settleSkillDecision(requestId: string): { skill: SkillVersion; approved: boolean } | null {
  const draft = draftForRequest(requestId);
  if (!draft) return null;
  const chat = getRequest(requestId)?.chat;
  if (chat?.kind !== 'decision' || !chat.chosen) return null;
  const label = chat.choices?.find((c) => c.key === chat.chosen)?.label;
  if (label === APPROVE) return { skill: approveVersion(draft.scope, draft.name, draft.version, 'user'), approved: true };
  if (label === REJECT) return { skill: rejectVersion(draft.scope, draft.name, draft.version), approved: false };
  return null;
}
