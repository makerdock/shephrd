import type { RequestRecord, SessionOutcome, TriageDecision, WorkKind } from '@shephrd/shared';
import { getRequest, newRequest, saveRequest } from './ledger.ts';
import { planReady, setPlanStatus } from './plan-registry.ts';
import { triageRequest } from './triage.ts';

/**
 * The intake gate every new Session passes (`spawnSession`): triage the request once (triage.ts), record the decision on
 * its ledger request, and enforce planner-first. A `planned` request whose plan is not yet approved never gets an
 * executing (`pr`) Session: it is spawned as a `plan` Session that runs fleet-planner and delivers the plan into the
 * registry (plan-registry.ts). Once the user approves the plan card, the Workspace agent spawns the execution Session
 * with the same `requestId` and the gate lets it through. Only a `pr` outcome is gated: a plan, ops or answer Session
 * the Workspace agent chose explicitly is not code execution.
 */

export interface IntakeOpts {
  request: string;
  prompt: string;
  kind: WorkKind;
  outcome?: SessionOutcome;
  requestId?: string;
}

export interface IntakeResult {
  req: RequestRecord;
  /** True when this call made the ledger request (a failed spawn cancels it). */
  created: boolean;
  outcome: SessionOutcome;
  triage: TriageDecision | null;
  /** The `pr` Session was turned into a planner Session. */
  planFirst: boolean;
}

export async function intakeGate(workspaceId: string, opts: IntakeOpts, triage: typeof triageRequest = triageRequest): Promise<IntakeResult> {
  const existing = opts.requestId ? getRequest(opts.requestId) : null;
  const req = existing ?? newRequest(workspaceId, opts.request, opts.prompt);
  const outcome = opts.outcome ?? 'pr';
  if (outcome !== 'pr') return { req, created: !existing, outcome, triage: req.triage ?? null, planFirst: false };
  if (!req.triage) {
    req.triage = await triage({ requestId: req.id, text: opts.request, prompt: opts.prompt, kind: opts.kind });
    saveRequest(req);
  }
  const planFirst = req.triage.class === 'planned' && !planReady(req.id);
  return { req, created: !existing, outcome: planFirst ? 'plan' : 'pr', triage: req.triage, planFirst };
}

/** Called once an executing Session of a planned request is up: its plan is now being carried out. */
export function markDispatched(r: IntakeResult): void {
  if (r.outcome === 'pr' && r.triage?.class === 'planned') setPlanStatus(r.req.id, 'dispatched');
}

/** What the planner Session is told, prepended to its prompt. */
export const PLAN_FIRST_NOTE = [
  'Intake triage routed this request as **planned** (non-trivial, multi-part or ambiguous), so nothing is built until a plan exists and is approved.',
  'Use the fleet-planner skill, without its subagent fan-out (a box refuses it; read and check the code yourself): turn the request into a PRD and ticket breakdown, re-verify it against the codebase, check it adversarially, and publish it. Do not change code or open a PR yet.',
  'Deliver the plan (`report_to_workspace` status `delivered`, outcome `plan`): it is recorded in the plan registry. The Workspace agent approves it for the user and the build follows from your plan: one Session per ticket, started by the Workspace agent. Do not start agents yourself (Sessions on a box cannot): write the tickets so each stands alone.',
  '',
].join('\n');
