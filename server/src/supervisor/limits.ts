import type { SupervisorCaps } from '@shephrd/shared';
import { UNANSWERED_TIMEOUT_MS, readLedger, writeLedger } from './store.ts';

/**
 * The Supervisor's caps on what it may send (docs/adr/0006-supervisor-agent.md §2.5), enforced here on the server, not by
 * the model. `message_workspace_agent` and `create_workspace` ask `checkInstruction` before acting and refuse with its
 * reason; `recordInstruction` counts one that went out. The counts live in `supervisor_kv` (store.ts), so a restart does
 * not reset them. The daily turn cap is `SupervisorAgent.send`'s.
 *
 * A forwarded `[report]` reply starts a turn like any other: its tool calls count against the same caps, and the
 * unanswered cap (1 per Workspace) is what stops instruct → reply → instruct from running on by itself.
 */

const HOUR_MS = 60 * 60_000;

const clock = (ms: number) => new Date(ms).toLocaleTimeString('en-GB', { hour: '2-digit', minute: '2-digit' });
const plural = (n: number, one: string, many: string) => `${n} ${n === 1 ? one : many}`;

/** The Supervisor's instructions so far in one turn: reset when a turn starts (`SupervisorAgent.send` and `report`). */
export class TurnBudget {
  used = 0;
  reset() {
    this.used = 0;
  }
}

/** Whether the target still owes a reply to this request (`WorkspaceAgent.instructionPending`). Absent: the ledger and its timeout alone decide. */
export type InFlight = (workspaceId: string, requestId: string) => boolean;

/**
 * Drop the open entries of `workspaceId` that can no longer be answered: the target keeps no watch for the request (a
 * restart took it) or sits idle with nothing queued. `instruct` sets the watch before `recordInstruction` runs, so a just-sent instruction is pending. The ledger is the Supervisor's
 * record; the target is the truth about whether a reply is still coming.
 */
function dropStale(ledger: ReturnType<typeof readLedger>, workspaceId: string, inFlight: InFlight | undefined): boolean {
  const list = ledger.open[workspaceId];
  if (!list || !inFlight) return false;
  const rest = list.filter((o) => inFlight(workspaceId, o.requestId));
  if (rest.length === list.length) return false;
  if (rest.length) ledger.open[workspaceId] = rest;
  else delete ledger.open[workspaceId];
  return true;
}

/** At server start: no reply can come for an instruction the restarted agents know nothing about, so none counts as unanswered. */
export function sweepOpen(inFlight: InFlight): number {
  const ledger = readLedger();
  let dropped = 0;
  for (const id of Object.keys(ledger.open)) {
    const before = ledger.open[id]?.length ?? 0;
    dropStale(ledger, id, inFlight);
    dropped += before - (ledger.open[id]?.length ?? 0);
  }
  if (dropped) writeLedger(ledger);
  return dropped;
}

/** Why the Supervisor may not send this Workspace another instruction now; null when it may. `name` is for the message only. */
export function checkInstruction(workspaceId: string, name: string, caps: SupervisorCaps, turn: TurnBudget, now = Date.now(), inFlight?: InFlight): string | null {
  if (turn.used >= caps.perTurn) return `cap reached: ${plural(caps.perTurn, 'instruction', 'instructions')} in one turn. Tell the user what is left and let them decide.`;
  const ledger = readLedger();
  if (dropStale(ledger, workspaceId, inFlight)) writeLedger(ledger);
  const open = (ledger.open[workspaceId] ?? []).filter((o) => now - o.at < UNANSWERED_TIMEOUT_MS).sort((a, b) => a.at - b.at);
  if (open.length >= caps.unansweredPerWorkspace) {
    // The slot that frees first by timeout is the one that leaves fewer than the cap open.
    const blocking = open[open.length - Math.max(caps.unansweredPerWorkspace, 1)]!;
    const retry = blocking.at + UNANSWERED_TIMEOUT_MS;
    return `cap reached: ${plural(open.length, 'instruction', 'instructions')} to ${name} still unanswered (request ${blocking.requestId}, sent ${clock(blocking.at)}; at most ${caps.unansweredPerWorkspace} at a time) and ${name} is still working on it. It counts as answered when its [report] reply arrives, when ${name} is idle, or at ${clock(retry)}; retry then, or wait for the reply instead of sending another.`;
  }
  const recent = (ledger.sent[workspaceId] ?? []).filter((t) => now - t < HOUR_MS).sort((a, b) => a - b);
  if (recent.length >= caps.perWorkspacePerHour) {
    // The slot that frees first is the one that leaves fewer than `perWorkspacePerHour` in the window.
    const next = recent[recent.length - Math.max(caps.perWorkspacePerHour, 1)]! + HOUR_MS;
    return `cap reached: ${plural(recent.length, 'instruction', 'instructions')} to ${name} in the last hour (limit ${caps.perWorkspacePerHour}); next allowed at ${clock(next)}.`;
  }
  return null;
}

/** An instruction went out: count it against the turn, the hour and the unanswered cap. */
export function recordInstruction(workspaceId: string, requestId: string, turn: TurnBudget, now = Date.now(), subject?: string) {
  turn.used++;
  const ledger = readLedger();
  ledger.sent[workspaceId] = [...(ledger.sent[workspaceId] ?? []).filter((t) => now - t < HOUR_MS), now];
  ledger.open[workspaceId] = [...(ledger.open[workspaceId] ?? []).filter((o) => now - o.at < UNANSWERED_TIMEOUT_MS), { requestId, at: now, ...(subject ? { subject } : {}) }];
  writeLedger(ledger);
}

/** The reply to `requestId` came back (or its turn failed): it no longer counts as unanswered. */
export function markAnswered(workspaceId: string, requestId: string) {
  const ledger = readLedger();
  const list = ledger.open[workspaceId];
  if (!list) return;
  const rest = list.filter((o) => o.requestId !== requestId);
  if (rest.length === list.length) return;
  if (rest.length) ledger.open[workspaceId] = rest;
  else delete ledger.open[workspaceId];
  writeLedger(ledger);
}
