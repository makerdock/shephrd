import type { Fleet } from '../fleet.ts';

const MAX_REPLY = 4000;
export const MAX_SUBJECT = 120;

/** Why a reply may not answer its request: `mixed` (its turn also handled other inputs), `failed` (the turn failed or said nothing). */
export interface SupervisorReplyFlag {
  kind: 'mixed' | 'failed';
  reason: string;
}

/**
 * A Workspace agent's reply to a Supervisor instruction, as the server forwards it. `subject` is what the instruction was
 * about (null: it predates subjects, so its reply is `unknown`, never flagged); `flag` says the reply may not be its answer.
 */
export interface SupervisorReply {
  workspaceId: string;
  requestId: string;
  text: string;
  error: string | null;
  subject?: string | null;
  flag?: SupervisorReplyFlag | null;
}

/** An instruction's subject: the explicit one, else the first non-empty line of the brief, on one line and at most 120 characters. */
export function instructionSubject(text: string, explicit?: string | null): string {
  const first = (explicit ?? '').trim() || text.split('\n').find((l) => l.trim()) || '';
  const line = first.replace(/\s+/g, ' ').trim();
  return line.length > MAX_SUBJECT ? `${line.slice(0, MAX_SUBJECT - 1)}…` : line;
}

/**
 * The `[report]` body the Supervisor gets for a Workspace agent's reply to its instruction: `<Workspace> replied: …`,
 * with the request id the instruction carried so the Supervisor can match them, the `Subject:` it was about, and, when the
 * server flagged the reply, a warning not to take it as the answer. Pure over the fleet state.
 */
export function supervisorReplyReport(fleet: Pick<Fleet, 'state'>, reply: SupervisorReply): string {
  const ws = fleet.state.workspaces.find((w) => w.id === reply.workspaceId);
  const name = ws?.profile?.name ?? ws?.name ?? reply.workspaceId;
  const body = reply.error ? `(its turn failed: ${reply.error})` : reply.text ? (reply.text.length > MAX_REPLY ? `${reply.text.slice(0, MAX_REPLY - 1)}…` : reply.text) : '(no text reply)';
  const lines = [`${name} replied: ${body} (request ${reply.requestId})`];
  lines.push(`Subject: ${reply.subject || 'unknown'}`);
  if (reply.subject && reply.flag) lines.push(`⚠ This reply may not answer request ${reply.requestId} (${reply.flag.reason}); do not treat it as the answer, ask again.`);
  return lines.join('\n');
}

/** `supervisorReplyReport`, but a failure to build it yields a plain line: the reply still ends the instruction (limits.ts `markAnswered`). */
export function safeReplyReport(fleet: Pick<Fleet, 'state'>, reply: SupervisorReply): string {
  try {
    return supervisorReplyReport(fleet, reply);
  } catch (err) {
    return `${reply.workspaceId} replied (request ${reply.requestId}); its report could not be built: ${(err as Error).message}`;
  }
}
