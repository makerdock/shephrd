/**
 * The approval for a mutating host_cli call: an ordinary permission card (`prompts/pending.ts`, tool `HostCli`) on the
 * asking Session's pane, so it shows in Needs-you on the Mac and iPhone like any other permission, names the Session
 * (`<Session>: <title>`), the exact command and the project, and is answered with `POST /prompts/:id/answer`. The
 * Workspace agent may answer it for the user unless it is a production change (`isProdHostCli`, enforced where it answers).
 * Polls like a hook does, so the card lives exactly while this call waits; nobody answering in `waitMs` is a "no".
 */
import { redact } from '../redact.ts';
import { HOST_CLI_TOOL } from './policy.ts';
import type { PendingPrompts } from '../prompts/pending.ts';
import type { Approver } from './service.ts';

export const APPROVAL_WAIT_MS = 10 * 60_000;

export function promptApprover(pending: PendingPrompts, waitMs = APPROVAL_WAIT_MS): Approver {
  return async ({ caller, decision, project }) => {
    const p = pending.open(
      {
        hook_event_name: 'PermissionRequest',
        tool_name: HOST_CLI_TOOL,
        tool_input: { name: decision.name, effect: decision.effect, prod: decision.prod, project, detail: redact(decision.display) },
      },
      caller.paneId,
      waitMs,
    );
    if (!p) return { ok: false, message: 'Shephrd could not show the approval card.' };
    const deadline = Date.now() + waitMs;
    try {
      while (Date.now() < deadline) {
        const r = await pending.poll(p.id, Math.min(20_000, Math.max(1, deadline - Date.now())));
        if (r === 'gone') return { ok: false, message: 'the approval card was withdrawn (answered elsewhere, or your turn moved on).' };
        if (r === 'pending') continue;
        if (r.kind === 'permission' && r.behavior === 'allow') return { ok: true, by: r.by ?? 'user' };
        return { ok: false, message: r.kind === 'permission' && r.behavior === 'deny' ? r.message : 'the user said no.' };
      }
      return { ok: false, message: 'nobody approved it in time (10 minutes).' };
    } finally {
      pending.close(p.id);
    }
  };
}
