import type { Fleet } from '../fleet.ts';
import { recordDecision } from '../workspace-agent/chat-ask.ts';
import { setApprovalRequest, type SkillVersion } from './store.ts';

/**
 * Approval of a skill's later versions through a "Needs you" card (`ask_decision`'s machinery: chat-ask.ts), never a
 * chat question. `requestApproval` raises the card; the user's pick arrives as a chat reply to the Workspace agent
 * (`replyToDecision`), which calls `settleSkillDecision` (settle.ts) so the draft is published or rejected by the server itself,
 * not by whatever the model does next. The Skills page's buttons call approve/reject directly (routes.ts) and
 * `closeCard` marks the card done.
 */

const APPROVE = 'Approve';
const REJECT = 'Reject';

/** Raise (or re-raise) the approval card for a draft and remember its request on the version. */
export async function requestApproval(fleet: Fleet, workspaceId: string, draft: SkillVersion): Promise<string> {
  const tag = `${draft.name} v${draft.version}`;
  const res = await recordDecision(
    fleet,
    workspaceId,
    {
      question: `Approve the new version of the skill "${draft.name}" (v${draft.version})?`,
      headline: `New version of the "${draft.name}" skill (v${draft.version}) is waiting for your OK; the current one stays in force until you approve.`,
      context: `${draft.description}\n\n${draft.body.slice(0, 600)}${draft.body.length > 600 ? '…' : ''}`,
      choices: [
        { label: APPROVE, reply: `Approve skill ${tag}`, recommended: true },
        { label: REJECT, reply: `Reject skill ${tag}` },
      ],
    },
    `agent:${workspaceId}`,
  );
  setApprovalRequest(draft.scope, draft.name, draft.version, res.requestId);
  return res.requestId;
}
