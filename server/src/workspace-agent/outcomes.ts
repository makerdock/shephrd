import { OPS_STEP_DECISIONS, OUTCOME_DECISIONS, SESSION_OUTCOMES, sessionOutcome } from '@shephrd/shared';
import type { OutcomeDecision, OutcomeDecisionKind, OutcomeDelivery, RequestRecord, SessionOutcome } from '@shephrd/shared';
import { SECRET_LINE } from '../secrets/help.ts';
import { readHeadline } from './card-text.ts';

/**
 * Session outcomes: what a Session ends in, declared by the Workspace agent at `spawn_session` (`SessionOutcome` in
 * packages/shared). Everything that used to assume "a Session ends in a merged PR" asks this module instead:
 *
 * - the brief and footer a Session starts with (`outcomeBrief`, `outcomeFooter`);
 * - how a plan/ops/answer Session hands its result over (`readDelivery`, from `report_to_workspace {status: 'delivered'}`)
 *   and what that does to its ledger request (`applyDelivery`);
 * - the user's call on it from the "Needs you" card (`applyDecision`, `decisionPrompt`);
 * - when such a Session is finished and can be closed without a merge (`closeReady`), and whether it waits on the user
 *   (`awaitingUser`), which the health check and the Session phase read.
 *
 * Pure (no herdr, no SQLite): `attention.ts`, `routes.ts`, `health.ts` and `sessions.ts` do the I/O.
 */

export type NonPrOutcome = Exclude<SessionOutcome, 'pr'>;

/** How a plan/ops/answer Session approaches its work. Goes before the refined prompt (a `pr` Session gets `KIND_BRIEF`). */
export const OUTCOME_BRIEF: Record<NonPrOutcome, string> = {
  plan:
    'Outcome: plan. Your deliverable is a plan or design doc for the user to approve or reject, not code. Read the code you need, then write the plan: the goal, the approach and why, what changes where (files, types, routes), the risks and open questions, and how it would be verified. Do not change code, push or open a PR. Publish it with the shephrd tool `publish_artifact` (kind `plan`; HTML or Markdown), then deliver it with `report_to_workspace` status `delivered`, `outcome: "plan"`, its `artifactId`, a `headline` (what the plan does and what to decide, in a line) and a 2–3 sentence `summary`. Then stop and wait: the user approves it or sends changes back; for changes, revise, republish over the same id, and deliver again.',
  ops:
    'Outcome: ops. Your deliverable is an action done and verified (a TestFlight upload, a deploy, a cloud test, a cleanup), not a PR. Say in a line what you will do and how you will verify it, do it, then verify it for real (the build shows up in TestFlight, the deploy answers, the test passed). Open a PR only if the work also needed a code change. Deliver with `report_to_workspace` status `delivered`, `outcome: "ops"`, a `headline` (the result and anything the user must check, in plain words: "Build 25 is uploaded; check TestFlight in about 15 min."), a `summary`, `details` (version, build number, what you checked) and `link` (the TestFlight, deploy or run URL) when there is one. If the last step has to be the user\'s (a 2FA prompt, a credential, a click in a console), deliver with `command` set to the exact step or command and wait for them.',
  answer:
    'Outcome: answer. Your deliverable is an answer or a research report, not code. Investigate (code, docs, data, the web), with evidence: file paths, links, numbers. Do not change code or open a PR. Deliver with `report_to_workspace` status `delivered`, `outcome: "answer"`, a `headline` (the answer in one short line) and `summary` set to the answer itself in a few plain sentences. For a longer report, also publish it with `publish_artifact` (kind `report`) and pass its `artifactId`.',
};

/**
 * How an agent writes the text on a "Needs you" card (`headline` on `report_to_workspace` and `ask_decision`). The card
 * shows the headline, the key link and the buttons; the long `summary` / `details` go under a collapsed Details.
 */
export const HEADLINE_RULE =
  'card headline: one or two short sentences a busy person can act on; no IDs, hashes or tool names unless needed to decide';

/** The line every Session's footer ends its "report back" sentence with, by outcome. */
const DELIVER_LINE: Record<SessionOutcome, string> = {
  pr: 'when you open a PR, and when you are done',
  plan: 'and when the plan is ready (status `delivered`, with the plan\'s `artifactId`)',
  ops: 'and when the action is done and verified (status `delivered`, with the result `link` / `details`, or the `command` the user must run)',
  answer: 'and when the answer is ready (status `delivered`, the answer in `summary`)',
};

/**
 * How a Session asks the user to decide something: researched options as one-tap choices (`report_to_workspace`
 * `choices`), the recommended one marked. They show as buttons under its message and on the user's "Needs you" card.
 */
export const DECISION_LINE =
  'Before you ask the user to decide something, research it: come back with 2–4 concrete options, mark the one you recommend (`recommended: true`, with a one-line reason as its `description`), and send them as `choices` with the `question` on `report_to_workspace` (status `blocked`). The user picks with one tap; the pick arrives in your chat as `Re: <question> (approval ask:<id>) — <choice>`. ' +
  `Whenever a report puts a card in front of the user (\`delivered\`, or \`choices\`), also send \`headline\`, the ${HEADLINE_RULE} (140 characters at most); everything else goes in \`summary\` / \`details\`, which the card keeps under Details.`;

/** The footer for a Session in its own worktree. `pr` is the original wording. */
export function outcomeFooter(outcome: SessionOutcome): string {
  return [
    '',
    '---',
    'You are a Session started by the Workspace agent in Shephrd, in your own git worktree and branch. Work only here; never touch main or the primary checkout.',
    `Report back with the shephrd MCP tool \`report_to_workspace\` (if you have it) when you start, when you are blocked on a decision, ${DELIVER_LINE[outcome]}. Shephrd also tells the Workspace agent when you go idle or blocked.`,
    DECISION_LINE,
    SECRET_LINE,
    outcome === 'pr'
      ? 'When the work is delivered, end with a short summary of what changed and where (branch, PR).'
      : `Done for you means delivered, not merged: no PR is expected${outcome === 'ops' ? ' unless the work needed a code change' : ''}. End with a short summary of what you delivered.`,
  ].join('\n');
}

/** The extra sentence a cloud or no-commits footer gets for a non-PR outcome (their own wording stays as it is). */
export function deliverNote(outcome: SessionOutcome): string {
  return outcome === 'pr' ? '' : `\nThis Session's outcome is \`${outcome}\`: report it with \`report_to_workspace\` status \`delivered\` ${DELIVER_LINE[outcome].replace(/^and when /, 'when ')}. No PR is expected.`;
}

// ---- Delivery -------------------------------------------------------------------------------

export class OutcomeError extends Error {
  status: number;
  constructor(status: number, message: string) {
    super(message);
    this.status = status;
  }
}

/** The cap on a delivery's `summary` and `details`. */
export const DELIVERY_TEXT_CAP = 20_000;

/** `v` cut at a line boundary over `max`, ending `[truncated N chars]`; `dropped` is N (0 when whole). */
export function cutText(v: unknown, max: number): { text: string | null; dropped: number } {
  if (typeof v !== 'string' || !v.trim()) return { text: null, dropped: 0 };
  const t = v.trim();
  if (t.length <= max) return { text: t, dropped: 0 };
  const head = t.slice(0, max);
  const nl = head.lastIndexOf('\n');
  const kept = (nl > max / 2 ? head.slice(0, nl) : head).trimEnd();
  const dropped = t.length - kept.length;
  return { text: `${kept}\n[truncated ${dropped} chars]`, dropped };
}

const str = (v: unknown, max: number): string | null => (typeof v === 'string' && v.trim() ? v.trim().slice(0, max) : null);

/**
 * A `report_to_workspace {status: 'delivered', …}` body as an `OutcomeDelivery`, checked against the Session's declared
 * outcome. Throws `OutcomeError(400)` with what to fix: the agent reads it as its tool result.
 */
export function readDelivery(body: Record<string, unknown>, declared: SessionOutcome, orchestratorId: string | null, now = Date.now()): OutcomeDelivery {
  if (body.outcome !== undefined && !SESSION_OUTCOMES.includes(body.outcome as SessionOutcome)) throw new OutcomeError(400, 'outcome is one of plan, ops, answer');
  const outcome = body.outcome === undefined ? declared : sessionOutcome(body.outcome);
  if (outcome === 'pr') throw new OutcomeError(400, 'This Session delivers a PR: report `pr-opened` with its link instead. `delivered` is for plan, ops and answer Sessions.');
  if (declared !== 'pr' && outcome !== declared) throw new OutcomeError(400, `This Session's outcome is ${declared}, not ${outcome}.`);
  const sum = cutText(body.summary, DELIVERY_TEXT_CAP);
  const summary = sum.text;
  if (!summary) throw new OutcomeError(400, 'summary is required');
  const det = cutText(body.details, DELIVERY_TEXT_CAP);
  const d: OutcomeDelivery = {
    outcome,
    summary,
    artifactId: str(body.artifactId, 64),
    path: str(body.path, 1000),
    link: str(body.link, 2000),
    details: det.text,
    command: str(body.command, 2000),
    headline: readHeadline(body.headline),
    orchestratorId,
    deliveredAt: now,
    ...(sum.dropped + det.dropped > 0 ? { truncatedChars: sum.dropped + det.dropped } : {}),
  };
  if (d.artifactId && !/^art-[0-9a-f]{6,32}$/.test(d.artifactId)) throw new OutcomeError(400, `artifactId ${d.artifactId} is not an artifact id (art-…)`);
  if (d.link && !/^https?:\/\//i.test(d.link)) throw new OutcomeError(400, 'link must be an http(s) URL');
  // `content` (the plan as Markdown or HTML) is published by the route and becomes `artifactId`; a cloud Session's long page goes through publish_artifact `path` instead.
  const content = typeof body.content === 'string' && body.content.trim().length > 0;
  if (outcome === 'plan' && !d.artifactId && !d.path && !content) throw new OutcomeError(400, 'A plan needs its document: publish it with publish_artifact and pass artifactId, or pass the markdown file as path, or the plan itself as content.');
  if (outcome === 'ops' && !d.link && !d.details && !d.command) throw new OutcomeError(400, 'An ops delivery needs its result: a link, details (version, build, what you verified), or the command the user must run.');
  return d;
}

/** A plan-first `pr` request: its plan delivery is an approval step, and the Session goes on to build. */
export const isPlanStep = (r: Pick<RequestRecord, 'planFirst' | 'outcome'> | null | undefined): boolean => !!r?.planFirst && (!r.outcome || r.outcome === 'pr');

/** Whether a delivered ops result still needs the user to do the last step (a `command`), so it isn't verified yet. */
export const needsUserStep = (d: OutcomeDelivery) => d.outcome === 'ops' && !!d.command;

/**
 * Record a delivery on its request: the latest one wins and clears an earlier decision (a revised plan asks again).
 * The request goes to `review` while the user has a call to make (a plan, an ops step that is theirs), else `done`.
 */
export function applyDelivery(r: RequestRecord, d: OutcomeDelivery): RequestRecord {
  // A plan-first `pr` Session delivers its plan as an intermediate approval: its declared outcome stays `pr`.
  if (!isPlanStep(r)) r.outcome = d.outcome;
  r.delivery = d;
  // One entry per Session (its latest), so a report can be read by Session after a later delivery replaced `delivery`.
  r.deliveries = [...(r.deliveries ?? []).filter((x) => x.orchestratorId !== d.orchestratorId || !d.orchestratorId), d].slice(-20);
  r.decision = null;
  if (r.status !== 'cancelled') r.status = d.outcome === 'plan' || needsUserStep(d) ? 'review' : 'done';
  return r;
}

/** The decisions a delivery's card offers. */
export const decisionsFor = (d: OutcomeDelivery): readonly OutcomeDecisionKind[] => (needsUserStep(d) ? OPS_STEP_DECISIONS : OUTCOME_DECISIONS[d.outcome]);

/** Record the user's decision on the request's delivery. Throws `OutcomeError` for one that doesn't fit. */
export function applyDecision(r: RequestRecord, kind: OutcomeDecisionKind, note: string | null, now = Date.now()): OutcomeDecision {
  const d = r.delivery;
  if (!d) throw new OutcomeError(409, `Request ${r.id} has nothing delivered to decide on.`);
  // A step handed to the user still takes Retry (not shown on its card): "it failed, try again".
  const allowed = needsUserStep(d) ? [...decisionsFor(d), 'retry' as const] : decisionsFor(d);
  if (!allowed.includes(kind)) throw new OutcomeError(400, `A ${d.outcome} delivery takes ${allowed.join(' or ')}, not ${kind}.`);
  const text = note?.trim() ? note.trim().slice(0, 4000) : null;
  if (kind === 'request-changes' && !text) throw new OutcomeError(400, 'Say what to change.');
  const decision: OutcomeDecision = { kind, note: text, at: now, by: 'user' };
  r.decision = decision;
  const building = kind === 'approve' && isPlanStep(r);
  if (r.status !== 'cancelled') r.status = kind === 'request-changes' || kind === 'retry' || kind === 'approve-step' || building ? 'in-progress' : 'done';
  return decision;
}

/**
 * The tagged approval for an ops step the user held back for themselves: it carries the exact command, so whoever gets it
 * (the Session that asked, or the Workspace agent when that Session is closed) can act on it without asking again. The
 * user pressed Approve on the card; nothing runs unless the receiver runs it.
 */
export function approvalMessage(d: OutcomeDelivery, decision: OutcomeDecision, toSession: boolean): string {
  const when = new Date(decision.at).toISOString();
  const lead = toSession
    ? 'The user approved the step you handed them. Do it now, verify it, and deliver again with report_to_workspace status delivered.'
    : 'The user approved this step from a Session that is now closed. Run it yourself (or reopen that Session), verify it, and tell the user the result.';
  return `[shephrd approval] ${lead}\nApproved by: the user, on the Needs-you card, at ${when}.\nApproved command:\n${d.command}`;
}

/** What the Session is told about the user's decision, or null when it needs no message (it will be closed). */
export function decisionPrompt(d: OutcomeDelivery, decision: OutcomeDecision, building = false): string | null {
  const note = decision.note ? `\n\nThe user said: ${decision.note}` : '';
  switch (decision.kind) {
    case 'request-changes':
      return `The user reviewed your plan and asked for changes.${note}\n\nRevise the plan, republish it over the same artifact${d.artifactId ? ` (${d.artifactId})` : ''}, and deliver it again with report_to_workspace status delivered.`;
    case 'approve-step':
      return approvalMessage(d, decision, true);
    case 'approve':
      return building ? `[shephrd approval] The user approved your plan${decision.note ? `. They said: ${decision.note}` : ''}. Approved, build it now: implement it in this Session, push, open the PR and report pr-opened. You are done when the PR merges; this approval does not end your Session.` : null;
    case 'retry':
      return `The user asked you to retry the ops work.${note}\n\nFind out what went wrong, do it again, verify it, and deliver again with report_to_workspace status delivered.`;
    default:
      return null;
  }
}

/** One line for the Workspace agent about a decision the user made on a card. */
export function decisionReport(name: string, orchestratorId: string | null, requestId: string, d: OutcomeDelivery, decision: OutcomeDecision, live: boolean, building = false): string {
  const who = `"${name}"${orchestratorId ? ` [${orchestratorId}]` : ''}`;
  const note = decision.note ? ` Their note: ${decision.note}` : '';
  switch (decision.kind) {
    case 'approve':
      if (building) return `The user approved the plan from ${who} (request ${requestId}).${note} ${live ? 'Shephrd told it to build now; it keeps running and is done when its PR merges.' : 'Its tab is closed: reopen_session it and tell it to build the approved plan.'} Do not spawn another Session for it.`;
      return `The user approved the plan from ${who} (request ${requestId}).${note} It closes by itself. If they want it built, spawn_session a pr Session from the plan with requestId ${requestId} (the intake gate lets it through now the plan is approved)${d.artifactId ? ` (${d.artifactId})` : ''}.`;
    case 'request-changes':
      return `The user asked ${who} to change its plan (request ${requestId}).${note} ${live ? 'Shephrd sent it the note; it will deliver again.' : 'Its tab is closed: reopen_session it and pass the note on.'}`;
    case 'approve-step':
      return `The user APPROVED the step from ${who} (request ${requestId}): \`${d.command}\`.${note} ${live ? 'Shephrd sent the approval to that Session; it will do it and deliver again.' : 'Its tab is closed, so this is the approval: [shephrd approval] run that exact command yourself (or reopen_session it), verify, and tell the user.'}`;
    case 'not-now':
      return `The user said not now to the step from ${who} (request ${requestId}): \`${d.command}\`.${note} Nothing was run. It closes by itself; bring it back if they ask.`;
    case 'done':
      return `The user marked the ops work of ${who} done (request ${requestId}).${note} It closes by itself.`;
    case 'retry':
      return `The user asked ${who} to retry its ops work (request ${requestId}).${note} ${live ? 'Shephrd sent it the note.' : 'Its tab is closed: reopen_session it (Recently closed) and ask it to retry.'}`;
    case 'acknowledge':
      return `The user read the answer from ${who} (request ${requestId}).`;
  }
}

// ---- Done ----------------------------------------------------------------------------------

/** A request's outcome, `pr` when it predates outcomes. */
export const outcomeOf = (r: Pick<RequestRecord, 'outcome'> | null | undefined, stamped?: SessionOutcome | null): SessionOutcome => sessionOutcome(stamped ?? r?.outcome);

/**
 * Whether a plan/ops/answer Session's work is finished so it can be closed without a merge, or null when it isn't (with
 * the reason for the logs):
 * - plan: the user approved it;
 * - ops: verified on delivery (no `command` left for the user) unless they asked for a retry, or they marked it done;
 * - answer: delivered.
 */
export function closeReady(r: Pick<RequestRecord, 'delivery' | 'decision' | 'planFirst' | 'outcome'> | null, selfId?: string | null): string | null {
  const d = r?.delivery;
  if (!d) return null;
  // A plan-first `pr` Session's plan is a step: approving it never closes the Session (it closes when its PR merges).
  if (isPlanStep(r)) return null;
  // The delivery and its decision belong to the Session that delivered: another Session on the same request, still
  // building, is never closed by them.
  if (selfId && d.orchestratorId && d.orchestratorId !== selfId) return null;
  const decision = r?.decision?.kind ?? null;
  switch (d.outcome) {
    case 'plan':
      return decision === 'approve' ? 'its plan was approved' : null;
    case 'ops':
      if (decision === 'done') return 'the user marked its ops work done';
      if (decision === 'not-now') return 'the user said not now to its ops step';
      if (decision === 'approve-step') return null;
      if (decision === 'retry') return null;
      return needsUserStep(d) ? null : 'its ops work was delivered and verified';
    case 'answer':
      return 'its answer was delivered';
  }
}

/** Whether a delivery is waiting on the user's call (its card is up). */
export function awaitingUser(r: Pick<RequestRecord, 'delivery' | 'decision'> | null): boolean {
  return !!r?.delivery && !r.decision;
}

/** The card title for a delivery. */
export function deliveryTitle(d: OutcomeDelivery, name: string, planStep = false): string {
  switch (d.outcome) {
    case 'plan':
      return planStep ? `Approve plan, then it builds: ${name}` : `Review plan: ${name}`;
    case 'ops':
      return needsUserStep(d) ? `Needs you to act: ${name}` : `Done: ${name}`;
    case 'answer':
      return `Answer: ${name}`;
  }
}

/** A linked PR as the auto-close rule reads it. */
export interface ClosePr {
  url: string;
  number: number | null;
  state: 'open' | 'draft' | 'merged' | 'closed';
  base?: string | null;
  /** When it merged (ms epoch), when known. */
  mergedAt?: number | null;
}

/**
 * Whether the user is still in the conversation, as the auto-close rule reads it (`pr` Sessions only):
 * - `asking`: the last reply ends by asking the user something (`asksUser`): it waits on them.
 * - `userPromptAt`: when the user last typed to it (Shephrd's own `[shephrd]` / `[from the Workspace agent]` turns don't count).
 * - `reportedDoneAt`: when the Session last reported `done` / `delivered` / `pr-opened`.
 */
export interface ClosePulse {
  asking: boolean;
  userPromptAt: number | null;
  reportedDoneAt: number | null;
}

/**
 * Why a Session can be closed automatically now, or null. Outcome first, so a merged PR never closes a Session whose
 * outcome is something else:
 * - `pr`: at least one PR, none open or draft, and every merged one went into `main` (the original rule).
 * - `plan` / `ops` / `answer`: only its own delivery (`closeReady`). A supporting PR it opened (a small fix an ops
 *   Session needed) merging is not the outcome: with nothing delivered it stays open and its request stays as it is.
 *   A supporting PR still open also keeps it open, so that work isn't cut off.
 *
 * A `pr` Session you are still talking to stays open (`pulse`): its last reply asks you something, or you typed after
 * its last PR merged. It becomes closable again once a PR merges after your prompt, or it reports done after it.
 */
export function autoCloseReason(
  outcome: SessionOutcome,
  r: Pick<RequestRecord, 'delivery' | 'decision'> | null,
  prs: ClosePr[],
  main: string,
  pulse?: ClosePulse,
  /** The Session being considered: with it, a delivery by another Session on the same request never closes it. */
  selfId?: string | null,
): string | null {
  if (prs.some((p) => p.state === 'open' || p.state === 'draft')) return null;
  if (outcome !== 'pr') return closeReady(r, selfId);
  const merged = prs.filter((p) => p.state === 'merged');
  if (!merged.length || merged.some((p) => p.base && p.base !== main)) return null;
  if (pulse?.asking) return null;
  if (pulse?.userPromptAt) {
    const settled = Math.max(pulse.reportedDoneAt ?? 0, ...merged.map((p) => p.mergedAt ?? 0));
    if (pulse.userPromptAt > settled) return null;
  }
  return `PR ${merged.map((p) => `#${p.number ?? p.url}`).join(', ')} merged to ${main}`;
}

/**
 * The PRs that are this Session's own, out of every PR linked to it. A request is shared by every Session on it, so its
 * PR list and a PR link in a transcript say nothing about who raised one: only a PR on this Session's branch, or one its
 * own plan or harness records (`ownedUrls`) is its. With no branch and no record, none is.
 */
export function ownPrs<T extends { url: string; head?: string | null }>(prs: readonly T[], own: { branch: string | null; urls: ReadonlySet<string> }): T[] {
  return prs.filter((p) => own.urls.has(p.url) || (!!own.branch && p.head === own.branch));
}

/**
 * How long a delivered ops/answer Session stays open after it delivered, so the Workspace agent can still ask it
 * follow-ups (its box is deleted on close). 10 min by default; `SHEPHRD_DELIVERED_GRACE_MS=0` closes at once. Not
 * applied once the user decided on the card. Computed from the stored `deliveredAt`, so a restart doesn't reset it.
 */
export const deliveredGraceMs = () => {
  const n = Number(process.env.SHEPHRD_DELIVERED_GRACE_MS);
  return process.env.SHEPHRD_DELIVERED_GRACE_MS !== undefined && Number.isFinite(n) && n >= 0 ? n : 600_000;
};
export const inDeliveryGrace = (outcome: string, r: { delivery?: { deliveredAt: number } | null; decision?: unknown } | null, now = Date.now(), grace = deliveredGraceMs()) =>
  outcome !== 'pr' && outcome !== 'plan' && !!r?.delivery && !r.decision && now - r.delivery.deliveredAt < grace;
