import { randomUUID } from 'node:crypto';
import type { Orchestrator, Routine } from '@shephrd/shared';
import type { Fleet } from '../fleet.ts';
import { db } from '../store/db.ts';
import type { Activity } from './activity.ts';
import type { WorkspaceAgents } from './agent.ts';
import { prInfo } from './attention.ts';
import { remember } from './ledger.ts';
import { askHaiku } from './cheap-model.ts';
import { sessionContext } from './sessions.ts';
import { ReminderScheduler } from './reminders.ts';
import { cancelOpenRuns, failInterruptedRuns, finishRun, startRun } from './scheduler-runs.ts';
import { SessionLiveness } from './liveness.ts';
import { promptTerminal } from '../cloud/box-terminal.ts';

/**
 * Routines: a yes/no check an orchestrator registers when it is waiting on something ("is PR #19 merged?", "has the
 * dispatch run finished all 17 tickets?"), re-run by Shephrd on a timer instead of the agent polling or promising to
 * look later. When a check comes back true, the Workspace agent gets a `[report]` to look at it again and act.
 *
 * - `pr-merged`: `gh pr view` only, no model. True when the PR merged; a PR closed without merging also fires (as
 *   false-but-final) so nobody waits forever.
 * - `question`: the cheapest model run that works: one tool-less Haiku turn (your Claude Code login, not persisted)
 *   over the Session's recent conversation, live activity and plan, which must answer `{"answer": true|false, "why"}`.
 *   Skipped while nothing changed in the Session since the last check, so an idle wait costs nothing.
 * - Each routine runs every `everyMs` (≥ 1 min) until it fires, is cancelled, or expires (default 24 h; the agent is
 *   told when one expires).
 * - The same 30 s timer also runs reminders (`reminders.ts`, the time-triggered sibling): one scheduler for both.
 *   It drives the Session liveness check too (`liveness.ts`): the five-minute startup check and the mid-run
 *   prompt scan that relays a stuck Session's prompt to the Workspace agent, never answering it.
 */

db.exec(`CREATE TABLE IF NOT EXISTS routines (
  id TEXT PRIMARY KEY, workspace_id TEXT NOT NULL, status TEXT NOT NULL, next_at INTEGER NOT NULL, json TEXT NOT NULL
)`);

const TICK_MS = 30_000;
const MIN_EVERY_MS = 60_000;
const DEFAULT_TTL_MS = 24 * 3600_000;

const save = (r: Routine) =>
  db.prepare(`INSERT OR REPLACE INTO routines (id, workspace_id, status, next_at, json) VALUES (?, ?, ?, ?, ?)`).run(r.id, r.workspaceId, r.status, r.nextAt, JSON.stringify(r));

export function listRoutines(workspaceId: string, activeOnly = false): Routine[] {
  const rows = db
    .prepare(`SELECT json FROM routines WHERE workspace_id = ? ${activeOnly ? `AND status = 'active'` : ''} ORDER BY next_at DESC LIMIT 50`)
    .all(workspaceId) as { json: string }[];
  return rows.map((r) => JSON.parse(r.json) as Routine);
}

export function getRoutine(id: string): Routine | null {
  const row = db.prepare(`SELECT json FROM routines WHERE id = ?`).get(id) as { json: string } | undefined;
  return row ? (JSON.parse(row.json) as Routine) : null;
}

export interface NewRoutine {
  workspaceId: string;
  /** The Project it watches; null for a Workspace-wide question. */
  orchestratorId: string | null;
  title: string;
  check: Routine['check'];
  everyMin?: number;
  hours?: number;
  createdBy: string;
}

export function addRoutine(n: NewRoutine): Routine {
  if (n.check.kind === 'pr-merged' && !/^https:\/\/github\.com\/[\w.-]+\/[\w.-]+\/pull\/\d+/.test(n.check.prUrl)) throw new Error('check.prUrl must be a GitHub PR URL');
  if (n.check.kind === 'question' && !n.check.question.trim()) throw new Error('check.question is required');
  const now = Date.now();
  const r: Routine = {
    id: `rt-${randomUUID().slice(0, 8)}`,
    workspaceId: n.workspaceId,
    orchestratorId: n.orchestratorId,
    title: n.title.slice(0, 120),
    check: n.check,
    everyMs: Math.max(MIN_EVERY_MS, Math.round((n.everyMin ?? 5) * 60_000)),
    expiresAt: now + Math.max(0.1, n.hours ?? DEFAULT_TTL_MS / 3600_000) * 3600_000,
    status: 'active',
    // The first check runs on the next tick.
    nextAt: now,
    createdAt: now,
    createdBy: n.createdBy,
    checks: 0,
    last: null,
  };
  save(r);
  remember({ kind: 'note', ref: r.id, workspaceId: r.workspaceId, text: `Routine "${r.title}" added by ${r.createdBy}: ${describeCheck(r)}` });
  return r;
}

export function cancelRoutine(id: string): Routine | null {
  const r = getRoutine(id);
  if (!r || r.status !== 'active') return r;
  r.status = 'cancelled';
  save(r);
  cancelOpenRuns('routine', id);
  return r;
}

export const describeCheck = (r: Routine) => (r.check.kind === 'pr-merged' ? `is ${r.check.prUrl} merged?` : r.check.question);

/** The model's reply: `{"answer": true|false, "why": "..."}`, possibly inside a code fence or with words around it. */
export function readVerdict(text: string): { answer: boolean; why: string } | null {
  const m = text.match(/\{[\s\S]*\}/);
  if (!m) return null;
  try {
    const j = JSON.parse(m[0]);
    if (typeof j.answer !== 'boolean') return null;
    return { answer: j.answer, why: typeof j.why === 'string' ? j.why.slice(0, 300) : '' };
  } catch {
    return null;
  }
}

/** One check's outcome; `final` ends the routine. `fingerprint` is the Session state a question check read. */
interface CheckResult {
  answer: boolean;
  final: boolean;
  why: string;
  fingerprint?: string | null;
}

/** A check that did not produce an answer: `skip` came due and had nothing to do, `error` could not run. */
type CheckSkipped = { skip: string };
type CheckFailed = { error: string };

export class Routines {
  private fleet: Fleet;
  private agents: WorkspaceAgents;
  private activity: Activity;
  private running = false;
  readonly reminders: ReminderScheduler;
  readonly liveness: SessionLiveness;

  constructor(fleet: Fleet, agents: WorkspaceAgents, activity: Activity) {
    this.fleet = fleet;
    this.agents = agents;
    this.activity = activity;
    this.reminders = new ReminderScheduler({
      deliver: (workspaceId, text) => this.agents.get(workspaceId).report(text, 'reminder'),
      workspaceIds: () => this.fleet.state.workspaces.map((w) => w.id),
      sessionName: (id) => this.fleet.orchestrators().find((o) => o.id === id)?.name ?? null,
      changed: () => this.fleet.publishStateSoon(),
    });
    // Runs a previous process left in flight can never finish.
    failInterruptedRuns();
    this.liveness = new SessionLiveness({
      // Only spawned Sessions (`o.session`) are watched: their rows are armed by spawnSession, and a plain Project
      // tab or a Workspace agent is someone else's liveness story.
      watched: () =>
        this.fleet
          .orchestrators()
          .filter((o) => o.session)
          .map((o) => ({ paneId: o.leadPaneId, orchestratorId: o.id, workspaceId: o.workspaceId, name: o.name, status: o.status })),
      // Through the prompt terminal: a cloud Session's box, never a dropped tab's screen (cloud/box-terminal.ts). It
      // shares each box's read cache with the Needs-you cards, so a tick adds no exec a card read already made.
      screen: (paneId) => promptTerminal.read(paneId, { lines: 60 }).then((r) => ({ text: r.text, source: r.source }), () => null),
      output: async (paneId) => {
        const c = await this.fleet.content(paneId).catch(() => null);
        return !c || c.mode === 'terminal' ? -1 : c.messages.length;
      },
      alert: (workspaceId, text) => this.agents.get(workspaceId).report(text),
    });
    setInterval(() => void this.tick(), TICK_MS);
  }

  private async tick() {
    // Reminders first, on their own guard: a slow routine check (a model call) never holds a due reminder back.
    void this.reminders.tick().catch((err) => console.error('[reminders] tick failed:', (err as Error).message));
    void this.liveness.tick().catch((err) => console.error('[liveness] tick failed:', (err as Error).message));
    if (this.running) return;
    this.running = true;
    try {
      const due = db.prepare(`SELECT json FROM routines WHERE status = 'active' AND next_at <= ?`).all(Date.now()) as { json: string }[];
      // One at a time: each may make a model call.
      for (const row of due) await this.run(JSON.parse(row.json) as Routine).catch((err) => console.error('[routines] check failed:', (err as Error).message));
    } finally {
      this.running = false;
    }
  }

  private async run(r: Routine) {
    const now = Date.now();
    if (now >= r.expiresAt) {
      r.status = 'expired';
      save(r);
      const runId = startRun({ kind: 'routine', itemId: r.id, workspaceId: r.workspaceId }, now);
      finishRun(runId, 'skipped', `Expired after ${r.checks} checks without becoming true`, now);
      this.ping(r, `Routine "${r.title}" [${r.id}] expired after ${r.checks} checks without becoming true (${describeCheck(r)}). Look at it again if it still matters.`);
      return;
    }
    r.nextAt = now + r.everyMs;
    const runId = startRun({ kind: 'routine', itemId: r.id, workspaceId: r.workspaceId }, now);
    try {
      const o = r.orchestratorId ? this.fleet.orchestrators().find((x) => x.id === r.orchestratorId) : undefined;
      const outcome = r.check.kind === 'pr-merged' ? await this.checkPr(r.check.prUrl) : await this.checkQuestion(r, r.check.question, o);
      const result = outcome && 'answer' in outcome ? outcome : null;
      r.checks++;
      if (result) r.last = { at: now, answer: result.answer, why: result.why, fingerprint: result.fingerprint ?? r.last?.fingerprint ?? null };
      if (outcome && 'skip' in outcome) finishRun(runId, 'skipped', outcome.skip);
      else if (outcome && 'error' in outcome) finishRun(runId, 'failed', outcome.error);
      else if (result) finishRun(runId, 'ok', `${result.answer ? 'True' : 'False'}${result.final && !result.answer ? ' (settled)' : ''}: ${result.why}`);
      else finishRun(runId, 'skipped', 'No answer this time');
      if (result?.final) {
        r.status = 'fired';
        save(r);
        this.ping(
          r,
          `Routine "${r.title}" [${r.id}] is ${result.answer ? 'TRUE' : 'settled (false)'}: ${result.why}${o ? ` — ${o.session ? 'Session' : 'Project'} "${o.name}" [${o.id}]` : ''}. Look at it again and act: close the Session, tell the user, or start the next step.`,
        );
        return;
      }
      save(r);
    } catch (err) {
      finishRun(runId, 'failed', (err as Error).message);
      throw err;
    }
  }

  private ping(r: Routine, text: string) {
    remember({ kind: 'report', ref: r.id, workspaceId: r.workspaceId, text });
    this.agents.get(r.workspaceId).report(text);
  }

  private async checkPr(url: string): Promise<CheckResult | CheckFailed> {
    const pr = await prInfo(url);
    if (!pr) return { error: `could not read ${url} (gh failed or the PR is not visible)` };
    if (pr.state === 'merged') return { answer: true, final: true, why: `${pr.repo}#${pr.number} "${pr.title}" merged` };
    if (pr.state === 'closed') return { answer: false, final: true, why: `${pr.repo}#${pr.number} was closed without merging` };
    return { answer: false, final: false, why: `${pr.repo}#${pr.number} is ${pr.state}, checks ${pr.checks ?? 'none'}` };
  }

  private async checkQuestion(r: Routine, question: string, o: Orchestrator | undefined): Promise<CheckResult | CheckSkipped | CheckFailed> {
    if (r.orchestratorId && !o) return { answer: false, final: true, why: 'the tab it watched is gone' };
    const ctx = o ? await sessionContext(this.fleet, this.activity, o) : { text: 'No session context.', fingerprint: `${Math.floor(Date.now() / 3600_000)}` };
    // Nothing moved since the last check: the answer can't have changed, so don't spend a model call.
    if (r.last && r.last.fingerprint === ctx.fingerprint) return { skip: 'Nothing changed in the Session since the last check' };
    let out = '';
    try {
      out = await askHaiku(
        `You check one condition for a supervisor of coding agents. Answer ONLY with JSON: {"answer": true|false, "why": "<one short sentence citing the evidence>"}. ` +
          `Answer true only if the context clearly shows the condition holds; if unsure, false. A turn ending is not the work being done.\n\n` +
          `Condition: ${question}\n\nContext:\n${ctx.text}`,
      );
    } catch (err) {
      console.error('[routines] model check failed:', (err as Error).message);
      return { error: `the model check failed: ${(err as Error).message}` };
    }
    const v = readVerdict(out);
    if (!v) return { answer: false, final: false, why: 'unreadable answer', fingerprint: null };
    return { ...v, final: v.answer, fingerprint: ctx.fingerprint };
  }
}
