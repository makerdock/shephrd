import { createHash } from 'node:crypto';
import type { AttentionPr, OutcomeDecision, OutcomeDelivery, Orchestrator, SessionOutcome } from '@shephrd/shared';
import { closeReady, deliveredGraceMs, inDeliveryGrace, needsUserStep } from './outcomes.ts';
import { db } from '../store/db.ts';
import type { ActivityLine } from './activity.ts';
import { asksUser, stillRunning } from './phase.ts';
import { askHaiku } from './cheap-model.ts';
import { redact } from '../redact.ts';
import { prInScope, refWorkspace, scopePrs } from './scope.ts';

/**
 * The Session health check: the built-in `health` reminder (`reminders.ts`, `every 2h` per Workspace by default). When
 * it fires, every active Session/Project (`level === 'project'`) is classified as **moving**, **stuck** (with a reason),
 * **waiting** on the user (with the exact question) or **done** (should close), and the Workspace agent is woken only
 * with what changed since the last check, as one `[reminder] Session health check: …`. It replaces the old `[sweep]`.
 *
 * - Facts per Session (`gatherFacts`): status, needs-you and the blocked prompt, `stillRunning`, plan progress,
 *   Workers, live activity since the last check (commits, pushes, failing test runs by `activity.ts` `testFailure`),
 *   PRs (state, checks, mergeable), unsaved work, quiet time, the last reply's tail, and whether the lead pane exists.
 * - A fingerprint of those facts; unchanged since the last check → the stored classification is reused, no model call.
 * - Classification: one tool-less Haiku turn (`classifyWithHaiku`) given the facts and the previous classification;
 *   a failed or unreadable answer falls back to `heuristic` (the old sweep's rules). A missing lead pane is always
 *   classified by the heuristic as stuck, so a crashed pane is never silent.
 * - `decide(prev, next, now)` (pure) says whether a change is reported. Only changes are: a known blocker that stays
 *   the same is re-surfaced at most once per `RESURFACE_MS` (24 h).
 * - Per Session in SQLite `session_health`; a Session that went away loses its row quietly.
 * - Scoped to the Workspace (`scope.ts`): only PRs in its own repo are facts (`FactSources.repos`; none when it has no
 *   GitHub remote), other repos' PR links in the reply and activity are redacted, facts about another Workspace's
 *   Session are dropped, and `scopeAction` never lets a `merge_pr` through for a PR that isn't one of the Session's
 *   own open PRs.
 *
 * - Outcome-aware (`outcomes.ts`): a `pr` Session is judged by its PRs as before. A plan/ops/answer Session is judged by
 *   its delivery: no PR is never "stuck" for it, a supporting PR merging never makes it "done", and the nudge is
 *   "deliver it" (`report_to_workspace` status `delivered`), not "commit, push and open a PR".
 *
 * Importable without a live herdr or the Agent SDK (tests import it): the live inputs are injected, and the SDK is
 * loaded only when the Haiku classifier actually runs.
 */

db.exec(`CREATE TABLE IF NOT EXISTS session_health (
  orchestrator_id TEXT PRIMARY KEY, workspace_id TEXT NOT NULL, state TEXT NOT NULL, reason TEXT NOT NULL,
  reason_key TEXT NOT NULL, fingerprint TEXT NOT NULL, at INTEGER NOT NULL, reported_at INTEGER, json TEXT NOT NULL
)`);

const MINUTE = 60_000;
const HOUR = 60 * MINUTE;
/** A known blocker that hasn't changed is re-surfaced at most this often, as a gentle reminder. */
export const RESURFACE_MS = 24 * HOUR;
/** A quiet Session with something to ship counts as stuck after this long (the old sweep's threshold). */
const STUCK_QUIET_MS = 10 * MINUTE;
/** Idle this long with nothing to ship is stuck too. */
const IDLE_MS = HOUR;
/** Activity window on a first check (no previous one). */
const FIRST_WINDOW_MS = 2 * HOUR;

export type HealthState = 'moving' | 'stuck' | 'waiting' | 'done';

export interface SessionFacts {
  id: string;
  workspaceId: string;
  name: string;
  /** A spawned Session (its own worktree) rather than a plain Project tab. */
  isSession: boolean;
  status: string;
  needsYou: boolean;
  /** The question the blocked lead or Worker is asking (a permission or input prompt), when parsed. */
  prompt: string | null;
  stillRunning: string | null;
  plan: string | null;
  workers: string;
  /** Activity lines since the last check, oldest first. */
  activity: string[];
  /** When the newest activity line happened (0: none). */
  lastActivityLineAt: number;
  commits: number;
  pushes: number;
  testRuns: number;
  failedTests: number;
  prs: Pick<AttentionPr, 'url' | 'number' | 'state' | 'checks' | 'mergeable' | 'base'>[];
  unsaved: string[];
  quietMs: number;
  lastReply: string | null;
  leadAlive: boolean;
  /** Evidence that a cloud Session's agent process exited in its box; null when it runs or can't be asked. */
  agentDied: string | null;
  /** What it ends in; `pr` for Sessions from before outcomes. */
  outcome: SessionOutcome;
  /** Its plan/ops/answer delivery and the user's decision on it, when there is one. */
  delivery: Pick<OutcomeDelivery, 'outcome' | 'command' | 'deliveredAt'> | null;
  decision: Pick<OutcomeDecision, 'kind' | 'note'> | null;
  /** The Workspace's PR-ready routine (pr-sweep.ts) is on: it sends this Session its PR conflicts and failing checks itself. */
  prRoutine?: boolean;
}

export interface Classification {
  state: HealthState;
  reason: string;
  /** The exact question for the user, when waiting. */
  question: string | null;
  /** The model says the blocker is the same one as last time. */
  sameAsBefore: boolean;
  /** What the Workspace agent should do. */
  action: string;
  /** Stable key for "the same reason": the heuristic's category, or the normalized question/reason. */
  key: string;
}

export interface HealthRow extends Classification {
  orchestratorId: string;
  workspaceId: string;
  name: string;
  fingerprint: string;
  at: number;
  reportedAt: number | null;
}

/** Previous classification and the facts → the new one, or null when the model failed (the heuristic takes over). */
export type Classifier = (facts: SessionFacts, prev: HealthRow | null) => Promise<Classification | null>;

// ---- Facts ----------------------------------------------------------------------------------

const norm = (s: string) => s.trim().toLowerCase().replace(/\s+/g, ' ');
const clip = (s: string, n: number) => (s.length > n ? `${s.slice(0, n - 1)}…` : s);

/** The end of a reply (where its question is), without markdown noise. */
function tail(text: string, n = 420): string {
  const t = text.replace(/```[\s\S]*?```/g, '').replace(/[#*_`>]/g, '').replace(/\n{2,}/g, '\n').trim();
  return t.length > n ? `…${t.slice(-(n - 1))}` : t;
}

export interface FactSources {
  /** PRs linked to the Session, its unsaved work and the blocked prompt's question (`Attention.shipFacts`). */
  ship: (o: Orchestrator) => Promise<{ prs: AttentionPr[]; unsaved: string[]; prompt: string | null }>;
  /** `Activity.recent` within `sinceMs`. */
  activity: (orchestratorId: string, sinceMs: number) => ActivityLine[];
  /** `Activity.failedTests` within `sinceMs`. */
  failedTests: (orchestratorId: string, sinceMs: number) => number;
  /** `Fleet.lastMessage`. */
  lastMessage: (paneId: string) => Promise<string | null>;
  /** `activity.ts` `isTestCommand`. */
  isTestCommand: (cmd: string) => boolean;
  /** The Workspace's repos (`scope.ts` `workspaceRepos`): PRs elsewhere are not this Session's. Empty: no remote. */
  repos: ReadonlySet<string>;
  /** Its outcome, delivery and decision (from its ledger request). Absent: the pane stamp, else `pr`. */
  outcome?: (o: Orchestrator) => { outcome: SessionOutcome; delivery: OutcomeDelivery | null; decision: OutcomeDecision | null };
  /** Why a cloud Session's agent process is gone (`cloud/agent-live.ts`), or null when it is running or can't be asked. */
  agentDied?: (o: Orchestrator) => Promise<string | null>;
  /** The PR-ready routine is active in this Workspace (its built-in reminder is on). */
  prRoutine?: boolean;
}

const PR_URL = /https:\/\/github\.com\/[\w.-]+\/[\w.-]+\/pull\/\d+/g;

/** Text with every PR link outside the Workspace's repos replaced, so the classifier can't attribute it. */
export function redactForeignPrs(text: string, repos: ReadonlySet<string>): string {
  return text.replace(PR_URL, (u) => (prInScope(u, repos) ? u : '[a PR in another repo]'));
}

/**
 * How long a Session has been quiet. A missing timestamp (0, as a pane herdr never saw move reports) is not "since 1970":
 * take the newest real one, else the last check's time, else 0.
 */
export function quietSince(stamps: (number | null | undefined)[], since: number | null, now: number): number {
  const known = stamps.filter((t): t is number => typeof t === 'number' && t > 0 && t <= now);
  return Math.max(0, now - (known.length ? Math.max(...known) : (since ?? now)));
}

/** Everything the classification reads about one Session. `since` is the last check's time. */
export async function gatherFacts(o: Orchestrator, since: number | null, src: FactSources, now = Date.now()): Promise<SessionFacts> {
  const windowMs = Math.max(MINUTE, now - (since ?? now - FIRST_WINDOW_MS));
  const lead = o.agents.find((a) => a.paneId === o.leadPaneId);
  const lines = src.activity(o.id, windowMs).map((l) => ({ ...l, text: redactForeignPrs(l.text, src.repos) }));
  const ship = await src.ship(o).catch(() => ({ prs: [] as AttentionPr[], unsaved: [] as string[], prompt: null }));
  const raw = lead ? await src.lastMessage(o.leadPaneId).catch(() => null) : null;
  const agentDied = await src.agentDied?.(o).catch(() => null) ?? null;
  const reply = raw ? redactForeignPrs(raw, src.repos) : null;
  const prs = scopePrs(ship.prs, src.repos);
  const todos = o.plan?.waves.flatMap((w) => w.todos) ?? [];
  const bash = lines.filter((l) => l.text.startsWith('Bash ')).map((l) => l.text.slice(5));
  const out = src.outcome?.(o) ?? { outcome: o.session?.outcome ?? 'pr', delivery: null, decision: null };
  return {
    id: o.id,
    workspaceId: o.workspaceId,
    name: o.name,
    isSession: !!o.session,
    status: o.status,
    needsYou: o.needsYou,
    prompt: ship.prompt ?? ([...lines].reverse().find((l) => l.text.startsWith('waiting: '))?.text.slice(9) ?? null),
    stillRunning: stillRunning(o),
    plan: o.plan
      ? `"${o.plan.title}" ${o.plan.status}, ${todos.filter((t) => t.status === 'merged').length}/${todos.length} todos merged`
      : null,
    workers: o.spawned.map((w) => `${w.role} ${w.status}`).join(', '),
    activity: lines.map((l) => `${new Date(l.at).toISOString().slice(11, 16)} ${l.who}: ${l.text}`),
    lastActivityLineAt: lines.at(-1)?.at ?? 0,
    commits: bash.filter((c) => /\bgit\s+(?:-C\s+\S+\s+)?commit\b/.test(c)).length,
    pushes: bash.filter((c) => /\bgit\s+(?:-C\s+\S+\s+)?push\b/.test(c)).length,
    testRuns: bash.filter((c) => src.isTestCommand(c)).length,
    failedTests: src.failedTests(o.id, windowMs),
    prs: prs.map((p) => ({ url: p.url, number: p.number, state: p.state, checks: p.checks, mergeable: p.mergeable, base: p.base })),
    unsaved: ship.unsaved,
    quietMs: quietSince([lead?.lastActivityAt, o.lastActivityAt, lines.at(-1)?.at], since, now),
    lastReply: reply ? tail(reply) : null,
    leadAlive: !!lead,
    agentDied,
    outcome: out.outcome,
    delivery: out.delivery ? { outcome: out.delivery.outcome, command: out.delivery.command ?? null, deliveredAt: out.delivery.deliveredAt } : null,
    decision: out.decision ? { kind: out.decision.kind, note: out.decision.note } : null,
    prRoutine: !!src.prRoutine,
  };
}

/** Quiet time in coarse buckets, so the fingerprint changes when a Session goes quiet, not every minute. */
const quietBucket = (ms: number) => (ms < STUCK_QUIET_MS ? 'active' : ms < IDLE_MS ? 'quiet' : ms < 6 * HOUR ? 'idle' : 'long');

/** What the classification depends on. Unchanged → the stored classification still holds. */
export function fingerprint(f: SessionFacts): string {
  const key = JSON.stringify([
    f.status,
    f.needsYou,
    f.prompt,
    f.stillRunning,
    f.plan,
    f.workers,
    f.lastActivityLineAt,
    f.failedTests > 0,
    f.prs.map((p) => [p.url, p.state, p.checks, p.mergeable]),
    f.unsaved,
    quietBucket(f.quietMs),
    f.lastReply,
    f.leadAlive,
    f.agentDied,
    f.outcome,
    f.delivery?.deliveredAt ?? null,
    f.decision?.kind ?? null,
  ]);
  return createHash('sha1').update(key).digest('hex').slice(0, 16);
}

/** The facts as the model reads them. */
export function describeFacts(f: SessionFacts): string {
  return redact(describeFactsRaw(f));
}

function describeFactsRaw(f: SessionFacts): string {
  const prs = f.prs.map((p) => `#${p.number ?? p.url} ${p.state}, checks ${p.checks ?? 'none'}${p.mergeable === false ? ', conflicts' : p.mergeable ? ', mergeable' : ''}`);
  return [
    `${f.isSession ? 'Session' : 'Project'} "${f.name}" [${f.id}]: lead ${f.leadAlive ? (f.agentDied ? `agent died in box (${f.agentDied})` : f.status) : 'pane is gone'}${f.needsYou ? ', blocked on the user' : ''}`,
    `Outcome: ${f.outcome}${f.outcome === 'pr' ? ' (done = its PR merged)' : ` (no PR expected; done = ${OUTCOME_DONE[f.outcome]})`}`,
    f.outcome !== 'pr' ? `Delivered: ${describeDelivery(f)}` : null,
    f.prompt ? `Prompt it shows: ${f.prompt}` : null,
    f.prRoutine ? 'PR-ready routine: on. It sends this Session its PR conflicts, failing checks and stale branches itself, so those alone are not "stuck".' : null,
    `Still running: ${f.stillRunning ?? 'no'}`,
    `Plan: ${f.plan ?? 'none reported'}`,
    `Workers: ${f.workers || 'none'}`,
    `Quiet for ${Math.round(f.quietMs / MINUTE)} min`,
    `Since the last check: ${f.commits} commits, ${f.pushes} pushes, ${f.testRuns} test runs (${f.failedTests} failing)`,
    `PRs: ${prs.join('; ') || 'none'}`,
    `Unsaved work: ${f.unsaved.join(', ') || 'none'}`,
    `Live activity (oldest first):\n${f.activity.slice(-20).join('\n') || 'none'}`,
    `Its last reply ends:\n${f.lastReply ?? '(none)'}`,
  ]
    .filter(Boolean)
    .join('\n');
}

/** What done means for a non-PR outcome, for the model. */
const OUTCOME_DONE: Record<Exclude<SessionOutcome, 'pr'>, string> = {
  plan: 'the user approved its plan',
  ops: 'the action is done and verified, with the result recorded',
  answer: 'the answer delivered',
};

function describeDelivery(f: SessionFacts): string {
  if (!f.delivery) return 'not yet';
  const what = needsUserStep(f.delivery as OutcomeDelivery) ? `yes, but the last step is the user's (${f.delivery.command})` : 'yes';
  const decided = f.decision ? `; the user said ${f.decision.kind}${f.decision.note ? `: ${f.decision.note}` : ''}` : '; waiting on the user\'s call on its card';
  return `${what}${decided}`;
}

// ---- Classification -------------------------------------------------------------------------

const keyOf = (state: HealthState, text: string) => `${state}:${norm(text).slice(0, 80)}`;

/** The deterministic fallback: the old sweep's rules plus waiting/done. Its keys are stable categories. */
export function heuristic(f: SessionFacts): Classification {
  const c = (state: HealthState, key: string, reason: string, action: string, question: string | null = null): Classification => ({
    state,
    reason,
    question,
    sameAsBefore: false,
    action,
    key: `${state}:${key}`,
  });
  // A Session that delivered is judged by its delivery before any dead or stuck branch: its agent or pane being gone
  // after delivering (a pane that closed, an agent that exited in its box: #643's `agentDied`) is not "died". Placed at
  // the top so branches added below it later cannot win over it. Only an active Session (blocked, working) skips this.
  if (deliveredNonPr(f) && !f.needsYou && f.status !== 'working' && !f.stillRunning) {
    const out = nonPr(f);
    if (out) return out;
  }
  if (!f.leadAlive) return c('stuck', 'pane-gone', 'its lead pane is gone (crashed or closed)', 'read_session it; reopen or close_session it');
  // A cloud Session whose Claude Code exited in a box that is still there: not "quiet", and nobody to nudge.
  if (f.agentDied) return c('stuck', 'agent-died', `agent died in box: ${f.agentDied}`, 'read_session it to see where it stopped, then reopen_session to continue it, or close_session (discard: true drops unpushed work in its box)');
  if (f.needsYou) {
    const q = f.prompt ?? (f.lastReply ? tail(f.lastReply, 300) : 'it is blocked on a prompt');
    return c('waiting', `prompt:${norm(q).slice(0, 80)}`, 'blocked on a prompt', 'answer it if it is a small call; bring the user permission prompts and real decisions', q);
  }
  if (f.status === 'working' || f.stillRunning) {
    if (f.failedTests >= 3) return c('stuck', 'failing-tests', `looping on a failing test (${f.failedTests} failing runs since the last check)`, 'send_to_session: stop, read the failure, and fix the cause before re-running');
    return c('moving', 'working', f.stillRunning ?? 'working', 'none');
  }
  // A plan-first `pr` Session waiting on its plan's approval (or revising it) is judged by that delivery; once the plan is
  // approved it is judged by its PRs like any `pr` Session.
  if (f.outcome !== 'pr' || (f.delivery?.outcome === 'plan' && f.decision?.kind !== 'approve')) {
    const outcome = nonPr(f);
    if (outcome) return outcome;
  }
  const open = f.prs.filter((p) => p.state === 'open' || p.state === 'draft');
  if (f.lastReply && asksUser(f.lastReply) && f.quietMs >= STUCK_QUIET_MS)
    return c('waiting', `asks:${norm(f.lastReply).slice(-80)}`, 'its last reply asks a question', 'answer it if it is a small call; otherwise bring it to the user', tail(f.lastReply, 300));
  if (f.quietMs < STUCK_QUIET_MS) return c('moving', 'recent', 'active recently', 'none');
  if (open.length) {
    const p = open[0]!;
    const pr = `PR #${p.number ?? p.url}`;
    if (p.state === 'draft') return c('stuck', `draft:${p.url}`, `${pr} is a draft`, 'send_to_session: finish it and mark it ready');
    // The PR-ready routine (pr-sweep.ts) sends these itself: nudging too would message the Session twice.
    if (f.prRoutine && (p.checks === 'failing' || p.mergeable === false)) return c('moving', `pr-routine:${p.url}`, `${pr} ${p.checks === 'failing' ? 'has failing checks' : 'has conflicts'}; the PR-ready routine has it`, 'none');
    if (p.checks === 'failing') return c('stuck', `failing:${p.url}`, `${pr} has failing checks`, 'send_to_session: fix the checks and push');
    if (p.mergeable === false) return c('stuck', `conflict:${p.url}`, `${pr} conflicts with ${p.base ?? 'main'}`, 'send_to_session: rebase and push');
    if (p.checks !== 'pending' && p.mergeable === true) return c('stuck', `green:${p.url}`, `${pr} is green and mergeable`, "tell the user it's ready to merge (the Merge button is on its row); merge_pr only on their explicit go-ahead for it");
    return c('moving', `pr:${p.url}`, `${pr} checks are ${p.checks ?? 'pending'}`, 'none');
  }
  if (f.outcome !== 'pr') {
    // Nothing delivered yet. A supporting PR that landed is not the outcome, and having no PR is normal.
    const deliver = `send_to_session: deliver the ${f.outcome} with report_to_workspace status delivered (or say what is in the way)`;
    if (f.prs.some((p) => p.state === 'merged')) return c('stuck', 'support-landed', `its supporting PR merged but the ${f.outcome} isn't delivered`, deliver);
    if (f.quietMs >= IDLE_MS || (f.lastReply && f.quietMs >= STUCK_QUIET_MS)) return c('stuck', 'undelivered', `quiet with its ${f.outcome} not delivered`, deliver);
    return c('moving', 'quiet', 'quiet, nothing delivered yet', 'none');
  }
  if (f.prs.length && f.prs.every((p) => p.state === 'merged' || p.state === 'closed')) return c('done', 'prs-landed', 'its PRs are merged or closed', 'close_session');
  const work = f.unsaved.filter((d) => d !== 'branch not pushed' || f.prs.length === 0);
  if (work.length) return c('stuck', 'unsaved', `${work.join(', ')} and no open PR`, "send_to_session: commit, push and open the PR, or close_session with discard if it's abandoned");
  if (f.quietMs >= IDLE_MS) return c('stuck', 'idle', 'idle for over an hour with nothing to ship', 'send_to_session to finish it, or close_session');
  return c('moving', 'quiet', 'quiet, nothing pending', 'none');
}

/** A plan/ops/answer Session (or a plan-first `pr` Session still on its plan) that has a delivery. */
const deliveredNonPr = (f: SessionFacts) => !!f.delivery && (f.outcome !== 'pr' || (f.delivery.outcome === 'plan' && f.decision?.kind !== 'approve'));

/** A plan/ops/answer Session that delivered: done (closes by itself), waiting on the user's call, or stuck on a note. */
function nonPr(f: SessionFacts): Classification | null {
  const d = f.delivery;
  if (!d) return null;
  const k = (state: HealthState, key: string, reason: string, action: string, question: string | null = null): Classification => ({ state, reason, question, sameAsBefore: false, action, key: `${state}:${key}` });
  const ready = closeReady({ delivery: d as OutcomeDelivery, decision: f.decision ? { ...f.decision, at: 0 } : null });
  if (ready && inDeliveryGrace(d.outcome, { delivery: d, decision: f.decision })) {
    const min = Math.max(1, Math.ceil((d.deliveredAt + deliveredGraceMs() - Date.now()) / 60_000));
    return k('done', `delivered:${f.outcome}`, ready, `none: it stays open about ${min} more min on purpose, so you can still ask it follow-up questions (read_report has its text); Shephrd closes it after. Do not close_session it`);
  }
  if (ready) return k('done', `delivered:${f.outcome}`, ready, 'none: Shephrd closes it by itself; close_session it if it is still open');
  if (f.decision && (f.decision.kind === 'request-changes' || f.decision.kind === 'retry')) {
    if (f.quietMs < STUCK_QUIET_MS) return k('moving', 'revising', `revising after the user's ${f.decision.kind}`, 'none');
    return k('stuck', `after-${f.decision.kind}`, `quiet since the user asked for ${f.decision.kind === 'retry' ? 'a retry' : 'changes'}`, `send_to_session: apply the user's note${f.decision.note ? ` ("${clip(f.decision.note, 120)}")` : ''} and deliver again`);
  }
  const q = d.outcome === 'plan' ? 'Approve the plan or request changes (its Needs you card)' : needsUserStep(d as OutcomeDelivery) ? `Run the last step: ${d.command}` : 'Check the result (its Needs you card)';
  return k('waiting', `delivered:${d.outcome}:${d.deliveredAt}`, `its ${d.outcome} is delivered and waits on the user`, 'it is on the user\'s Needs you card; mention it once, no nudging the Session', q);
}

const STATES: HealthState[] = ['moving', 'stuck', 'waiting', 'done'];

/** The model's reply, possibly inside a code fence or with words around it. Null when it isn't usable. */
export function readClassification(text: string): Classification | null {
  const m = text.match(/\{[\s\S]*\}/);
  if (!m) return null;
  try {
    const j = JSON.parse(m[0]);
    if (!STATES.includes(j.state)) return null;
    const reason = typeof j.reason === 'string' && j.reason.trim() ? clip(j.reason.trim(), 300) : j.state;
    const question = typeof j.question === 'string' && j.question.trim() ? clip(j.question.trim(), 500) : null;
    return {
      state: j.state,
      reason,
      question,
      sameAsBefore: j.sameAsBefore === true,
      action: typeof j.action === 'string' && j.action.trim() ? clip(j.action.trim(), 300) : 'none',
      key: keyOf(j.state, question ?? reason),
    };
  } catch {
    return null;
  }
}

/** One tool-less Haiku turn (`cheap-model.ts`), like routines.ts. Null on any failure (the heuristic takes over). */
export const classifyWithHaiku: Classifier = async (facts, prev) => {
  let out = '';
  try {
    out = await askHaiku(
        `You check on one coding agent for its supervisor. Classify it and answer ONLY with JSON: ` +
        `{"state": "moving"|"stuck"|"waiting"|"done", "reason": "<one short sentence citing the evidence>", "question": "<the exact question it asks the user, or null>", "sameAsBefore": true|false, "action": "<what the supervisor should do, one line>"}.\n` +
        `- moving: making real progress (commits, pushes, passing work, a plan advancing, a Worker running).\n` +
        `- stuck: not progressing — looping on a failing test, no activity, a crashed or missing pane, unsaved work with no PR, a PR with failing checks/conflicts/draft (unless the PR-ready routine line says it has them), or a green PR nobody merged. The action is a specific instruction to send it (send_to_session: ...); for a green PR it is to tell the user it is ready to merge, never to merge it yourself (merge_pr only on the user's explicit go-ahead for that PR).\n` +
        `- The Outcome line decides what finished means. For plan, ops and answer, no PR is expected: never call one stuck for having no PR or unsaved notes, never call it done because a supporting PR merged; nudge it to deliver (send_to_session: deliver it with report_to_workspace status delivered). Delivered and waiting on the user's call is waiting.\n` +
        `- waiting: it asked the user something or shows a permission/input prompt. Put the exact question in "question".\n` +
        `- done: its outcome is delivered (pr: PRs merged; plan: approved; ops: done and verified; answer: delivered) and it should be closed (action: close_session).\n` +
        `A turn ending is not the work being done. "sameAsBefore": true when the state and blocker are the same as the previous classification below (same question, same failure), even if worded differently.\n\n` +
        `Previous classification: ${prev ? JSON.stringify({ state: prev.state, reason: prev.reason, question: prev.question }) : 'none (first check)'}\n\n` +
        describeFacts(facts),
    );
  } catch (err) {
    console.error('[health] model check failed:', (err as Error).message);
    return null;
  }
  return readClassification(out);
};

/**
 * A classification whose action merges a PR keeps it only when every PR it names is one of the Session's own open
 * PRs (already scoped to the Workspace's repo) — a model reading a relayed reply could otherwise name another repo's
 * PR, and the heuristic is only as good as its facts. Anything else becomes "read_session" with the reason why.
 */
export function scopeAction(c: Classification, f: Pick<SessionFacts, 'prs'>): Classification {
  if (!/merge_pr/i.test(c.action)) return c;
  const open = f.prs.filter((p) => p.state === 'open');
  const nums = new Set(open.map((p) => p.number).filter((n): n is number => n !== null));
  const urls = new Set(open.map((p) => p.url));
  const named = [...c.action.matchAll(/#(\d+)/g)].map((m) => Number(m[1]));
  const namedUrls = c.action.match(PR_URL) ?? [];
  const ok = open.length > 0 && named.every((n) => nums.has(n)) && namedUrls.every((u) => urls.has(u));
  return ok ? c : { ...c, action: "read_session it: the PR it names isn't one of this Session's open PRs in this Workspace's repo; never merge_pr it from here" };
}

// ---- Deciding what to report ----------------------------------------------------------------

export interface Decision {
  report: boolean;
  why: 'new' | 'stuck' | 'moving-again' | 'new-reason' | 'resurface' | 'unchanged' | 'quiet';
}

/**
 * Whether a Session's new classification is worth waking the Workspace agent for. Pure.
 * - First sight: moving → quiet; stuck, waiting or done → report.
 * - A new state: stuck → moving is reported, any move into stuck/waiting/done is; other moves into moving are quiet.
 * - The same state: moving and done stay quiet; stuck or waiting with the same reason (`sameAsBefore` or the same
 *   key) are quiet unless the last report was `RESURFACE_MS` ago (a gentle reminder); a different reason is reported.
 */
export function decide(prev: Pick<HealthRow, 'state' | 'key' | 'reportedAt' | 'at'> | null, next: Pick<Classification, 'state' | 'key' | 'sameAsBefore'>, now: number): Decision {
  if (!prev) return next.state === 'moving' ? { report: false, why: 'quiet' } : { report: true, why: 'new' };
  if (prev.state !== next.state) {
    if (next.state === 'moving') return prev.state === 'stuck' ? { report: true, why: 'moving-again' } : { report: false, why: 'quiet' };
    return { report: true, why: next.state === 'stuck' ? 'stuck' : 'new' };
  }
  if (next.state === 'moving' || next.state === 'done') return { report: false, why: 'unchanged' };
  const same = next.sameAsBefore || next.key === prev.key;
  if (!same) return { report: true, why: 'new-reason' };
  const since = prev.reportedAt ?? prev.at;
  return now - since >= RESURFACE_MS ? { report: true, why: 'resurface' } : { report: false, why: 'unchanged' };
}

// ---- Storage --------------------------------------------------------------------------------

export function healthRows(workspaceId: string): HealthRow[] {
  return (db.prepare(`SELECT json FROM session_health WHERE workspace_id = ?`).all(workspaceId) as { json: string }[]).map((r) => JSON.parse(r.json) as HealthRow);
}

const saveRow = (r: HealthRow) =>
  db
    .prepare(`INSERT OR REPLACE INTO session_health (orchestrator_id, workspace_id, state, reason, reason_key, fingerprint, at, reported_at, json) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`)
    .run(r.orchestratorId, r.workspaceId, r.state, r.reason, r.key, r.fingerprint, r.at, r.reportedAt, JSON.stringify(r));

// ---- The check ------------------------------------------------------------------------------

export interface HealthDeps {
  /** Facts for every active Session/Project of the Workspace; `since(id)` is its last check (null: first). */
  collect: (since: (orchestratorId: string) => number | null) => Promise<SessionFacts[]>;
  classify: Classifier;
}

export interface HealthResult {
  /** One line per change for the Workspace agent, or null when nothing changed (no message at all). */
  message: string | null;
  /** "3 moving · 1 stuck · 1 waiting on you" → the reminder's `lastResult`. */
  summary: string;
  rows: HealthRow[];
  /** How many model calls were made (tests). */
  modelCalls: number;
}

/** One line for a reported change, with what to do. */
function line(row: HealthRow, why: Decision['why']): string {
  const who = `"${row.name}" [${row.orchestratorId}]`;
  switch (row.state) {
    case 'moving':
      return `${who} is moving again: ${row.reason}.`;
    case 'stuck':
      return `${who} is stuck${why === 'resurface' ? ' (still, for over a day)' : ''}: ${row.reason}. Do it yourself: ${row.action}.`;
    case 'waiting':
      return `${who} ${why === 'resurface' ? 'is still waiting on the user (gentle reminder)' : 'is waiting on the user'}: "${row.question ?? row.reason}". Answer it yourself if it's a small call; bring it to the user only for merges, deploys, repo creation, permission prompts or real decisions.`;
    case 'done':
      return row.action.includes('Do not close_session') ? `${who} is done: ${row.reason}. ${row.action.slice(6)}.` : `${who} is done: ${row.reason}. close_session it.`;
  }
}

export function summarize(rows: Pick<HealthRow, 'state'>[]): string {
  if (!rows.length) return 'no active Sessions';
  const n = (s: HealthState) => rows.filter((r) => r.state === s).length;
  const parts = [
    n('moving') ? `${n('moving')} moving` : null,
    n('stuck') ? `${n('stuck')} stuck` : null,
    n('waiting') ? `${n('waiting')} waiting on you` : null,
    n('done') ? `${n('done')} done` : null,
  ];
  return parts.filter(Boolean).join(' · ');
}

/** Run the check for one Workspace: classify, store, and return the changes (the `health` builtin handler's result). */
export async function runHealthCheck(workspaceId: string, deps: HealthDeps, now = Date.now()): Promise<HealthResult> {
  const prevRows = new Map(healthRows(workspaceId).map((r) => [r.orchestratorId, r]));
  // Facts about another Workspace's Session never reach this Workspace's agent.
  const facts = (await deps.collect((id) => prevRows.get(id)?.at ?? null)).filter(
    (f) => f.workspaceId === workspaceId && (refWorkspace(f.id) ?? workspaceId) === workspaceId,
  );
  const lines: string[] = [];
  const rows: HealthRow[] = [];
  let modelCalls = 0;
  for (const f of facts) {
    const prev = prevRows.get(f.id) ?? null;
    const fp = fingerprint(f);
    let next: Classification;
    if (prev && prev.fingerprint === fp) next = { ...prev, sameAsBefore: true };
    else if (!f.leadAlive) next = heuristic(f);
    else {
      modelCalls++;
      next = (await deps.classify(f, prev).catch(() => null)) ?? heuristic(f);
    }
    next = scopeAction(next, f);
    const d = decide(prev, next, now);
    const row: HealthRow = {
      orchestratorId: f.id,
      workspaceId,
      name: f.name,
      state: next.state,
      reason: next.reason,
      question: next.question,
      sameAsBefore: next.sameAsBefore,
      action: next.action,
      // A blocker the model calls the same keeps its key, so a re-worded reason stays "the same" next time too.
      key: next.sameAsBefore && prev && prev.state === next.state ? prev.key : next.key,
      fingerprint: fp,
      at: now,
      reportedAt: d.report ? now : (prev?.reportedAt ?? null),
    };
    saveRow(row);
    rows.push(row);
    if (d.report) lines.push(line(row, d.why));
  }
  // Sessions that went away: drop their rows quietly.
  const live = new Set(facts.map((f) => f.id));
  for (const id of prevRows.keys()) if (!live.has(id)) db.prepare(`DELETE FROM session_health WHERE orchestrator_id = ?`).run(id);
  const message = lines.length ? `${lines.length === 1 ? '1 change' : `${lines.length} changes`} since the last check (${summarize(rows)}). Act on each:\n${lines.map((l) => `- ${l}`).join('\n')}` : null;
  return { message, summary: summarize(rows), rows, modelCalls };
}
