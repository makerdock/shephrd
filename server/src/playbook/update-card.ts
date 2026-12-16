import { SUPERVISOR_ID, SUPERVISOR_PANE_ID } from '@shephrd/shared';
import type { Fleet } from '../fleet.ts';
import { recordAnswer } from '../workspace-agent/chat-ask.ts';
import { markPlaybookUpdateNotified, pendingPlaybookUpdate } from './store.ts';

const DIFF_MAX = 3500;

/**
 * At boot: when the global playbook was hand-edited (store.ts could not upgrade it), raise ONE Needs-you card under
 * "Supervisor" saying a new default is available, with the diff against it. Once per default version, remembered on
 * disk, so a restart never repeats it. A failure leaves the version un-notified and is retried at the next boot.
 */
export async function raisePlaybookUpdateCard(fleet: Fleet): Promise<boolean> {
  const pending = pendingPlaybookUpdate();
  if (!pending) return false;
  const diff = pending.diff.length > DIFF_MAX ? `${pending.diff.slice(0, DIFF_MAX)}\n… (cut; full text under Settings → Playbook → default)` : pending.diff;
  await recordAnswer(
    fleet,
    SUPERVISOR_ID,
    {
      question: 'A playbook update is available',
      answer: `The new default Workspace agent playbook moves request shaping to the Supervisor and keeps Workspace agents as managers. Yours has edits, so it was left alone. Reset the global playbook to take the new default, or fold in what you want. Changes from yours to the new default:\n${diff}`,
    },
    SUPERVISOR_PANE_ID,
  );
  markPlaybookUpdateNotified(pending.version);
  return true;
}
