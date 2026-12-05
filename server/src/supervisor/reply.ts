import type { Fleet } from '../fleet.ts';

const MAX_REPLY = 4000;

/**
 * The `[report]` body the Supervisor gets for a Workspace agent's reply to its instruction: `<Workspace> replied: …`,
 * with the request id the instruction carried so the Supervisor can match them. Pure over the fleet state.
 */
export function supervisorReplyReport(fleet: Pick<Fleet, 'state'>, reply: { workspaceId: string; requestId: string; text: string; error: string | null }): string {
  const ws = fleet.state.workspaces.find((w) => w.id === reply.workspaceId);
  const name = ws?.profile?.name ?? ws?.name ?? reply.workspaceId;
  const body = reply.error ? `(its turn failed: ${reply.error})` : reply.text ? (reply.text.length > MAX_REPLY ? `${reply.text.slice(0, MAX_REPLY - 1)}…` : reply.text) : '(no text reply)';
  return `${name} replied: ${body} (request ${reply.requestId})`;
}
