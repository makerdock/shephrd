import type { RequestRecord, SessionOutcome, TriageDecision, WorkKind } from '@shephrd/shared';
import { getRequest, newRequest, saveRequest } from './ledger.ts';
import { planReady, setPlanStatus } from './plan-registry.ts';
import { triageRequest } from './triage.ts';

/**
 * The intake gate every new Session passes (`spawnSession`): triage the request once (triage.ts), record the decision on
 * its ledger request, and add a plan-first step. A `planned` request whose plan is not yet approved gets a `pr` Session
 * with `planFirst`: it runs fleet-planner, delivers the plan into the registry (plan-registry.ts) as an intermediate
 * approval, and builds once the user approves (the approval is sent into the Session). Its outcome stays `pr`. Only a `pr` outcome is gated: a plan, ops or answer Session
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
  /** The `pr` Session starts with a plan for approval (`outcome` stays `pr`). */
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
  // The declared outcome is never rewritten: plan-first is a step in front of the build, not the Session's outcome.
  if (planFirst && !req.planFirst) {
    req.planFirst = true;
    saveRequest(req);
  }
  return { req, created: !existing, outcome, triage: req.triage, planFirst };
}

/** Called once an executing Session of a planned request is up: its plan is now being carried out. */
export function markDispatched(r: IntakeResult): void {
  if (r.outcome === 'pr' && !r.planFirst && r.triage?.class === 'planned') setPlanStatus(r.req.id, 'dispatched');
}

/** What a plan-first `pr` Session is told, prepended to its prompt. */
export const PLAN_FIRST_NOTE = [
  'Intake triage routed this request as **planned** (non-trivial, multi-part or ambiguous), so write and get a plan approved before you build. Your outcome is still `pr`: you are done when your PR merges, not when the plan is approved.',
  'Step 1 (plan): use the fleet-planner skill, without its subagent fan-out (a box refuses it; read and check the code yourself): a PRD and ticket breakdown, re-verified against the codebase and checked adversarially. Publish it with `publish_artifact` (kind `plan`) and deliver it with `report_to_workspace` status `delivered`, `outcome: "plan"`, its `artifactId`, a `headline` and a `summary`. Do not change code or open a PR yet.',
  'Then wait. When the user approves, a message tells you to build it. If they ask for changes, revise, republish over the same id and deliver again. Do not stop or close yourself after the plan: approval does not end your Session.',
  'Step 2 (build): do the work in this Session as the approved plan says (do not start agents yourself; a Session on a box cannot), push, open the PR and report `pr-opened`.',
  '',
].join('\n');
