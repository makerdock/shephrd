import type { AttentionPr, PrSweepLine, SessionPr } from '@shephrd/shared';
import { db } from '../store/db.ts';
import type { PrRef, PrReviewSet } from '../github/pr-detail.ts';
import { settled } from './merge-gate.ts';
import { activeInfra, classifyRuns, clearInfra, infraFor, ownerOf, pruneInfra, raiseInfra, type RunFact } from './actions-infra.ts';
import { closeEligible, conflicted, markRerun, rerunDone } from './pr-ctas.ts';
import { MAX_AUTO, blockedSame, type RecoveryRow } from './recovery.ts';
import { classify, decisionCard, isHandled, markPendingFix, markSent, pendingReviews, reviewText, storedVerdict, type TriageVerdict } from './review-triage.ts';

/**
 * The PR-ready routine: the built-in `pr-ready` reminder (reminders.ts, every 30 min per Workspace, pausable like the
 * health check) plus a debounced run after a PR merges and on the PRs section's refresh. It keeps every PR a Session
 * here raised ready for the user to approve, and **never merges**: there is no merge in `SweepAction`, and the deps carry
 * no merge. Merging stays the user's Merge button.
 *
 * Per open Session PR (`decidePr`, pure; a PR nobody here raised, a human's, is never touched):
 * - **conflicts** (`mergeable` false or `DIRTY`) → the owning Session resolves them (recovery.ts, code `conflicts`; its
 *   prompt says to report a product choice as blocked with choices, which becomes your decision card). A PR with
 *   conflicts is never ready. `mergeable` null is GitHub still working it out: wait, and read it fresh after two such reads.
 * - **checks failing** → re-run the failed runs once per head commit (flakes cost no agent), then the Session fixes them.
 *   Unless Actions never started the jobs (`startup_failure`, billing / spending-limit / no-runner annotations,
 *   actions-infra.ts): that is no code failure, so nothing is re-run or sent, and one card per GitHub owner says why.
 * - **a Session already reported `blocked` on this failure** (same PR, same code, same head) → not sent again.
 * - **behind** its base, no conflicts → Update branch on GitHub (no agent); if GitHub refuses, the Session updates it.
 * - **a draft quiet 14 days whose Session is closed** → closed, with a comment; the branch is kept; a card says so.
 * - anything else (ready, running, review, branch rules) → nothing: the row's buttons are yours.
 *
 * One tick (`planTick`) never fans out: one message per owning Session (its PRs batched, `Recovery.dispatchBatch`), at
 * most `MAX_AUTO` fixes under way per Workspace, one closed Session reopened, one Session-less PR handed to the Workspace
 * agent, five GitHub writes. A failed fix goes to the Workspace agent first, not to Needs you (recovery.ts `escalate`).
 */

export type SweepFixCode = 'conflicts' | 'checks-failing' | 'behind' | 'changes-requested';

export type SweepAction =
  | { kind: 'none'; why: string }
  | { kind: 'wait'; refetch: boolean }
  | { kind: 'update-branch' }
  | { kind: 'rerun' }
  | { kind: 'fix'; code: SweepFixCode }
  | { kind: 'close-stale'; reason: string };

/** Who owns the PR now: a live Session (busy while it works on something), a closed one, or none (gone). */
export interface SweepOwner {
  live: { id: string; name: string } | null;
  closedId: string | null;
  busy: boolean;
}

export interface SweepContext {
  /** Raised by a Session here (the Pull requests list's own rows). */
  owned: boolean;
  owner: SweepOwner | null;
  /** A recovery is under way for it. */
  fixing: boolean;
  /** A recovery for it failed and was handed on: not again by itself. */
  escalated: boolean;
  now: number;
  /** Actions could not start this head's jobs (billing, spending limit, no runner): not a code failure. */
  infra?: boolean;
  /** A Session reported blocked on this code for this head already: never the same recovery twice. */
  blocked?: (code: SweepFixCode) => boolean;
}

/** What the routine remembers per PR (`pr_sweep`). */
export interface SweepMemory {
  /** Reads in a row with `mergeable` unknown. */
  nullReads: number;
  /** GitHub refused Update branch for this head: the Session updates it instead. */
  updateFailedHead: string | null;
  /** The last thing the routine did about it, for the row's line. */
  last: { text: string; at: number; tone: PrSweepLine['tone'] } | null;
  /** `reviewDecision|updatedAt` when its reviews were last read (review triage reads them again only when it changes). */
  reviewKey?: string | null;
}

export const emptyMemory = (): SweepMemory => ({ nullReads: 0, updateFailedHead: null, last: null });

/** Reads in a row with `mergeable` unknown before one is made past the cache. */
export const NULL_READS_REFETCH = 2;

/** What to do about one PR, pure. Never a merge. */
export function decidePr(pr: AttentionPr, ctx: SweepContext, mem: SweepMemory, rerunHead: (sha: string | null | undefined) => boolean): SweepAction {
  const a = decideRaw(pr, ctx, mem, rerunHead);
  return a.kind === 'fix' && ctx.blocked?.(a.code) ? { kind: 'none', why: 'its Session reported blocked on this already' } : a;
}

function decideRaw(pr: AttentionPr, ctx: SweepContext, mem: SweepMemory, rerunHead: (sha: string | null | undefined) => boolean): SweepAction {
  if (settled(pr)) return { kind: 'none', why: pr.state };
  if (!ctx.owned) return { kind: 'none', why: 'not raised by a Session here' };
  if (ctx.fixing) return { kind: 'none', why: 'a fix is under way' };
  if (ctx.escalated) return { kind: 'none', why: 'a fix failed; the Workspace agent has it' };
  if (pr.state === 'draft') {
    const stale = closeEligible(pr, ctx.now);
    if (stale && !ctx.owner?.live) return { kind: 'close-stale', reason: stale };
    return { kind: 'none', why: 'draft' };
  }
  if (conflicted(pr)) return { kind: 'fix', code: 'conflicts' };
  if (pr.mergeable === null) return { kind: 'wait', refetch: mem.nullReads + 1 >= NULL_READS_REFETCH };
  if (pr.checks === 'failing' && ctx.infra) return { kind: 'none', why: 'Actions could not start the jobs (billing or runners)' };
  if (pr.checks === 'failing') return pr.headSha && !rerunHead(pr.headSha) ? { kind: 'rerun' } : { kind: 'fix', code: 'checks-failing' };
  if (pr.mergeState === 'BEHIND') return pr.headSha && mem.updateFailedHead === pr.headSha ? { kind: 'fix', code: 'behind' } : { kind: 'update-branch' };
  return { kind: 'none', why: 'nothing the routine can do' };
}

export interface Candidate {
  url: string;
  pr: AttentionPr;
  row: SessionPr;
  action: Exclude<SweepAction, { kind: 'none' } | { kind: 'wait' }>;
  owner: SweepOwner | null;
  /** `changes-requested`: the reviews it answers (review-triage.ts), and their text for the Session. */
  reviewIds?: number[];
  detail?: string;
}

export const TICK_CAPS = { writes: 5, reopens: 1, gone: 1 } as const;

export interface TickPlan {
  /** One message per owning Session: key = its tab id, or `closed:<id>` for the one reopened. */
  fixes: { owner: SweepOwner; reopen: boolean; items: Candidate[] }[];
  writes: Candidate[];
  /** A Session-less PR the Workspace agent is asked to start a fix Session for. */
  gone: Candidate[];
  /** Over a cap or a busy Session: next tick. */
  deferred: Candidate[];
}

/** Spread one tick's candidates under the caps, pure. `activeFixes` is how many fixes are under way in the Workspace. */
export function planTick(cands: readonly Candidate[], activeFixes: number, maxActive = MAX_AUTO): TickPlan {
  const plan: TickPlan = { fixes: [], writes: [], gone: [], deferred: [] };
  let room = Math.max(0, maxActive - activeFixes);
  const groups = new Map<string, { owner: SweepOwner; reopen: boolean; items: Candidate[] }>();
  let reopens = 0;
  for (const c of cands) {
    if (c.action.kind !== 'fix') {
      if (plan.writes.length < TICK_CAPS.writes) plan.writes.push(c);
      else plan.deferred.push(c);
      continue;
    }
    const o = c.owner;
    if (!o || (!o.live && !o.closedId)) {
      if (plan.gone.length < TICK_CAPS.gone) plan.gone.push(c);
      else plan.deferred.push(c);
      continue;
    }
    if (o.live && o.busy) {
      plan.deferred.push(c);
      continue;
    }
    const key = o.live ? o.live.id : `closed:${o.closedId}`;
    let g = groups.get(key);
    if (!g) {
      if (!o.live && reopens >= TICK_CAPS.reopens) {
        plan.deferred.push(c);
        continue;
      }
      if (!o.live) reopens += 1;
      g = { owner: o, reopen: !o.live, items: [] };
      groups.set(key, g);
    }
    if (room <= 0) {
      plan.deferred.push(c);
      continue;
    }
    g.items.push(c);
    room -= 1;
  }
  plan.fixes = [...groups.values()].filter((g) => g.items.length);
  return plan;
}

// ---- Memory ---------------------------------------------------------------------------------------

db.exec(`CREATE TABLE IF NOT EXISTS pr_sweep (pr_url TEXT PRIMARY KEY, workspace_id TEXT NOT NULL, json TEXT NOT NULL, updated_at INTEGER NOT NULL)`);

const key = (url: string) => url.toLowerCase();

export function getMemory(url: string): SweepMemory {
  const row = db.prepare(`SELECT json FROM pr_sweep WHERE pr_url = ?`).get(key(url)) as { json: string } | undefined;
  return row ? { ...emptyMemory(), ...(JSON.parse(row.json) as Partial<SweepMemory>) } : emptyMemory();
}

export function saveMemory(workspaceId: string, url: string, m: SweepMemory, now = Date.now()) {
  db.prepare(`INSERT OR REPLACE INTO pr_sweep (pr_url, workspace_id, json, updated_at) VALUES (?, ?, ?, ?)`).run(key(url), workspaceId, JSON.stringify(m), now);
}

db.exec(
  `CREATE TABLE IF NOT EXISTS pr_sweep_closed (pr_url TEXT PRIMARY KEY, workspace_id TEXT NOT NULL, number INTEGER, title TEXT NOT NULL, reason TEXT NOT NULL, at INTEGER NOT NULL)`,
);

/** How long a card names the PRs the routine closed. */
export const CLOSED_CARD_MS = 3 * 86_400_000;

export function recentClosures(workspaceId: string, now = Date.now()): { url: string; number: number | null; title: string; reason: string; at: number }[] {
  return db
    .prepare(`SELECT pr_url AS url, number, title, reason, at FROM pr_sweep_closed WHERE workspace_id = ? AND at > ? ORDER BY at DESC`)
    .all(workspaceId, now - CLOSED_CARD_MS) as {
    url: string;
    number: number | null;
    title: string;
    reason: string;
    at: number;
  }[];
}

/** The informational card for the PRs the routine closed lately (`system:pr-closed`), or null. */
export function closedCardText(list: ReturnType<typeof recentClosures>): { title: string; summary: string; at: number } | null {
  if (!list.length) return null;
  const names = list.map((c) => `#${c.number ?? '?'} "${c.title.slice(0, 60)}" (${c.reason})`);
  return {
    title: list.length === 1 ? `Closed a stale PR: #${list[0]!.number ?? '?'}` : `Closed ${list.length} stale PRs`,
    summary: `The PR-ready routine closed ${names.join(', ')}: drafts with no activity whose Session is closed. Their branches are kept; reopen any on GitHub.`,
    at: list[0]!.at,
  };
}

/** The line under a PR row: what is under way for it, else what the routine last did (for 6 hours). */
export function sweepLine(row: RecoveryRow | null, mem: SweepMemory | null, now: number): PrSweepLine | null {
  const ago = (at: number) => {
    const m = Math.max(0, Math.round((now - at) / 60_000));
    return m < 1 ? 'just now' : m < 60 ? `${m}m ago` : `${Math.round(m / 60)}h ago`;
  };
  if (row && (row.status === 'fixing' || row.status === 'waiting') && row.code !== 'checks-pending') {
    const who = row.sessionName ?? 'its Session';
    return row.status === 'fixing'
      ? { text: `Fixing: ${who} asked ${ago(row.dispatchedAt ?? row.startedAt)}`, tone: 'working', at: row.updatedAt }
      : { text: `${who} pushed a fix; waiting for GitHub`, tone: 'working', at: row.updatedAt };
  }
  if (row && row.status === 'needs-you' && row.action === 'sweep')
    return { text: `Fix didn't land: ${row.reason ?? row.message}`, tone: 'warning', at: row.updatedAt };
  if (mem?.last && now - mem.last.at < 6 * 3600_000) return { text: `${mem.last.text} ${ago(mem.last.at)}`, tone: mem.last.tone, at: mem.last.at };
  return null;
}

// ---- The run ----------------------------------------------------------------------------------------

export interface PrSweepDeps {
  /** The Pull requests list's Session PRs (`Attention.workspacePrs(ws).prs`). */
  prs: (workspaceId: string) => Promise<SessionPr[]>;
  /** `prInfo(url, maxAgeMs)`. */
  read: (url: string, maxAgeMs: number) => Promise<AttentionPr | null>;
  owner: (workspaceId: string, row: SessionPr, pr: AttentionPr) => SweepOwner | null;
  /** The PR's recovery row as recovery.ts has it (`Recovery.forPr`). */
  recovery: (url: string) => RecoveryRow | null;
  /** Fixes under way in the Workspace (`Recovery.activeCount`). */
  activeFixes: (workspaceId: string) => number;
  /** Claim and send one Session's batch (recovery.ts `begin({hold})` + `dispatchBatch`). Returns the rows. */
  fix: (workspaceId: string, items: { pr: AttentionPr; code: SweepFixCode; row: SessionPr; detail?: string }[], reopen: boolean) => Promise<RecoveryRow[]>;
  /** Review triage (review-triage.ts). Absent: reviews are left alone. */
  triage?: {
    /** `PrGithub.reviews`: the reviews and open threads only. */
    reviews: (ref: PrRef) => Promise<PrReviewSet | null>;
    /** One cheap-model turn (`askHaiku`). */
    ask: (prompt: string) => Promise<string>;
    /** A Needs-you decision card whose pick goes to the owning Session (or the Workspace agent without one). Its id. */
    decision: (workspaceId: string, owner: SweepOwner, body: Record<string, unknown>) => Promise<string | null>;
  };
  github: {
    updateBranch: (ref: PrRef, sha: string | null) => Promise<unknown>;
    rerunFailed: (ref: PrRef, sha: string) => Promise<number>;
    /** `PrGithub.checkRunFacts`. Absent: every failing check counts as code. */
    checkRunFacts?: (ref: PrRef, sha: string) => Promise<RunFact[]>;
    close: (ref: PrRef, comment: string) => Promise<void>;
  };
  toSession: (orchestratorId: string, text: string) => Promise<void>;
  /** The ledger's record of a close. */
  record: (workspaceId: string, url: string, text: string) => void;
  /** Lists and cards changed (a close, a write). */
  changed: () => void;
  now?: () => number;
}

export interface SweepResult {
  /** For the Workspace agent (`[reminder] PR-ready check: …`); null when the tick did nothing. */
  message: string | null;
  /** The reminder's one-line `lastResult`. */
  summary: string;
  done: string[];
}

const refOf = (url: string): PrRef | null => {
  const m = url.match(/^https:\/\/github\.com\/([\w.-]+)\/([\w.-]+)\/pull\/(\d+)$/);
  return m ? { owner: m[1]!, name: m[2]!, number: Number(m[3]) } : null;
};

export class PrSweep {
  private deps: PrSweepDeps;
  private running = new Map<string, Promise<SweepResult>>();
  private lastRun = new Map<string, number>();
  private timers = new Map<string, ReturnType<typeof setTimeout>>();

  constructor(deps: PrSweepDeps) {
    this.deps = deps;
  }

  private now() {
    return this.deps.now?.() ?? Date.now();
  }

  /** A run soon after a PR event (a merge moves every other PR's base), at most every `NUDGE_MIN_MS`. */
  nudge(workspaceId: string, delayMs = 15_000) {
    if (this.timers.has(workspaceId)) return;
    const wait = Math.max(delayMs, (this.lastRun.get(workspaceId) ?? 0) + NUDGE_MIN_MS - this.now());
    const t = setTimeout(() => {
      this.timers.delete(workspaceId);
      void this.run(workspaceId).catch((err) => console.error('[pr-sweep] run failed:', (err as Error).message));
    }, wait);
    t.unref?.();
    this.timers.set(workspaceId, t);
  }

  /** One pass over the Workspace's Session PRs (joins a pass under way). */
  run(workspaceId: string): Promise<SweepResult> {
    const going = this.running.get(workspaceId);
    if (going) return going;
    const p = this.pass(workspaceId).finally(() => {
      this.running.delete(workspaceId);
      this.lastRun.set(workspaceId, this.now());
    });
    this.running.set(workspaceId, p);
    return p;
  }

  /**
   * The PR's new reviews (review-triage.ts): a decision goes on a card now; the fixes come back as one candidate for the
   * Session's batch. Null when the reviews couldn't be read (read again next tick).
   */
  private async triage(
    workspaceId: string,
    row: SessionPr,
    pr: AttentionPr,
    owner: SweepOwner,
    decided: string[],
  ): Promise<{ fix: { ids: number[]; detail: string } | null } | null> {
    const t = this.deps.triage;
    const ref = refOf(row.url);
    if (!t || !ref) return null;
    const set = await t.reviews(ref);
    if (!set) return null;
    const fixes: { id: number; text: string }[] = [];
    for (const r of pendingReviews(set, isHandled)) {
      const v: TriageVerdict = storedVerdict(r.id) ?? (await classify(pr.title, r, t.ask));
      if (v.verdict === 'decision') {
        const card = await t.decision(workspaceId, owner, decisionCard(row.url, pr.number, r, v)).catch((err) => {
          console.error('[pr-sweep] decision card failed:', (err as Error).message);
          return null;
        });
        if (!card) continue;
        markSent([r.id], row.url, v, this.now());
        saveMemory(workspaceId, row.url, { ...getMemory(row.url), last: { text: 'A review needs your decision', at: this.now(), tone: 'warning' } }, this.now());
        if (owner.live) {
          await this.deps
            .toSession(
              owner.live.id,
              `[shephrd] A review on your PR ${row.url} asks for a product decision, so it went to the user as a Needs-you card ("${v.question}"). Don't change that part until their pick comes back to you; address the rest of the review as usual.`,
            )
            .catch(() => {});
        }
        decided.push(`a review on #${pr.number} needs the user's call: put it on a Needs-you card (${v.question})`);
      } else {
        markPendingFix(r.id, row.url, this.now());
        fixes.push({ id: r.id, text: reviewText(r) });
      }
    }
    if (!fixes.length) return { fix: null };
    return { fix: { ids: fixes.map((f) => f.id), detail: fixes.map((f) => f.text).join('\n\n').slice(0, 1200) } };
  }

  private async pass(workspaceId: string): Promise<SweepResult> {
    const now = this.now();
    const rows = (await this.deps.prs(workspaceId)).filter((r) => r.state === 'open' || r.state === 'draft');
    const cands: Candidate[] = [];
    const waits: string[] = [];
    const decided: string[] = [];
    let triaged = 0;
    // Per GitHub owner: did an Actions run start / fail to start on one of its PRs this pass (actions-infra.ts).
    const seen = new Map<string, { started: boolean; infra: boolean }>();
    pruneInfra(now);
    const raisedInfra: string[] = [];
    const probes = new Map<string, Promise<ReturnType<typeof classifyRuns> | null>>();
    for (const row of rows) {
      let pr = await this.deps.read(row.url, 60_000);
      if (!pr) continue;
      const owner0 = ownerOf(row.url);
      const ref0 = refOf(row.url);
      let infra = false;
      // Looked at when checks fail, and for an owner with a card up, on any PR (that is how the card clears).
      if (owner0 && ref0 && pr.headSha && this.deps.github.checkRunFacts && (pr.checks === 'failing' || activeInfra().some((r) => r.owner === owner0))) {
        const sha = pr.headSha;
        let p = probes.get(`${row.url}@${sha}`);
        if (!p) {
          p = this.deps.github.checkRunFacts(ref0, sha).then(classifyRuns, (err: Error) => {
            console.error('[pr-sweep] check runs unreadable:', err.message);
            return null;
          });
          probes.set(`${row.url}@${sha}`, p);
        }
        const probe = await p;
        if (probe) {
          const o = seen.get(owner0) ?? { started: false, infra: false };
          if (probe.infra) {
            // Next to a real code failure the Session still gets the code path; the card is raised either way.
            infra = !probe.codeFailing;
            o.infra = true;
            if (!infraFor(owner0)) {
              raisedInfra.push(owner0);
              this.deps.changed();
            }
            raiseInfra(owner0, probe.infra.kind, probe.infra.reason, row.url, now);
          }
          if (probe.started) o.started = true;
          seen.set(owner0, o);
        }
      }
      const mem = getMemory(row.url);
      const rec = this.deps.recovery(row.url);
      const fixing = !!rec && (rec.status === 'fixing' || rec.status === 'waiting');
      const escalated = !!rec && rec.status === 'needs-you';
      const owner = this.deps.owner(workspaceId, row, pr);
      const ctx: SweepContext = { owned: true, owner, fixing, escalated, now, infra, blocked: (code) => blockedSame(row.url, code, pr!.headSha ?? null, now) };
      let action = decidePr(pr, ctx, mem, (sha) => rerunDone(row.url, sha));
      if (action.kind === 'wait' && action.refetch) {
        pr = (await this.deps.read(row.url, 0)) ?? pr;
        action = decidePr(pr, ctx, { ...mem, nullReads: 0 }, (sha) => rerunDone(row.url, sha));
      }
      const nullReads = action.kind === 'wait' ? mem.nullReads + 1 : 0;
      if (nullReads !== mem.nullReads) saveMemory(workspaceId, row.url, { ...mem, nullReads }, now);
      if (action.kind === 'wait') waits.push(`#${pr.number}`);
      if (action.kind === 'none' && pr.state === 'open' && !fixing && !escalated && owner && (owner.live || owner.closedId) && triaged < TRIAGE_PER_TICK) {
        const reviewKey = `${pr.reviewDecision ?? ''}|${pr.updatedAt ?? ''}`;
        if (reviewKey !== (mem.reviewKey ?? null) || hasPendingFix(row.url)) {
          triaged += 1;
          const t = await this.triage(workspaceId, row, pr, owner, decided).catch((err) => {
            console.error('[pr-sweep] review triage failed:', (err as Error).message);
            return null;
          });
          if (t) saveMemory(workspaceId, row.url, { ...getMemory(row.url), reviewKey }, now);
          if (t?.fix) cands.push({ url: row.url, pr, row, action: { kind: 'fix', code: 'changes-requested' }, owner, reviewIds: t.fix.ids, detail: t.fix.detail });
        }
      }
      if (action.kind === 'none' || action.kind === 'wait') continue;
      cands.push({ url: row.url, pr, row, action, owner });
    }
    // Actions ran something for an owner and failed to start nothing: the card is over.
    for (const [owner, o] of seen) if (o.started && !o.infra && clearInfra(owner)) this.deps.changed();
    const plan = planTick(cands, this.deps.activeFixes(workspaceId));
    const done: string[] = [];
    const note = (url: string, text: string, tone: PrSweepLine['tone'], patch: Partial<SweepMemory> = {}) => {
      const mem = getMemory(url);
      saveMemory(workspaceId, url, { ...mem, ...patch, last: { text, at: this.now(), tone } }, this.now());
    };
    for (const c of plan.writes) {
      const ref = refOf(c.url);
      if (!ref) continue;
      const n = `#${c.pr.number}`;
      try {
        if (c.action.kind === 'update-branch') {
          await this.deps.github.updateBranch(ref, c.pr.headSha ?? null);
          note(c.url, `Updated with ${c.pr.base || 'main'}`, 'info');
          done.push(`updated ${n} with ${c.pr.base || 'main'}`);
          if (c.owner?.live) {
            await this.deps
              .toSession(
                c.owner.live.id,
                `[shephrd] The PR-ready routine merged ${c.pr.base || 'main'} into your PR's branch on GitHub (${c.url}). Run git pull before your next push.`,
              )
              .catch(() => {});
          }
        } else if (c.action.kind === 'rerun' && c.pr.headSha) {
          const runs = await this.deps.github.rerunFailed(ref, c.pr.headSha);
          markRerun(c.url, c.pr.headSha, this.now());
          note(c.url, runs ? 'Re-ran the failed checks' : 'No failed Actions run to re-run', 'info');
          done.push(runs ? `re-ran the failed checks on ${n}` : `found no Actions run to re-run on ${n} (it goes to its Session next)`);
        } else if (c.action.kind === 'close-stale') {
          const reason = c.action.reason;
          await this.deps.github.close(
            ref,
            `Closed by Shephrd's PR-ready routine: ${reason}, and the Session that opened it is closed. The branch is kept; reopen this PR any time.`,
          );
          db.prepare(`INSERT OR REPLACE INTO pr_sweep_closed (pr_url, workspace_id, number, title, reason, at) VALUES (?, ?, ?, ?, ?, ?)`).run(
            key(c.url),
            workspaceId,
            c.pr.number,
            c.pr.title,
            reason,
            this.now(),
          );
          note(c.url, `Closed (${reason})`, 'info');
          this.deps.record(
            workspaceId,
            c.url,
            `The PR-ready routine closed ${c.pr.repo ?? ''}${n} "${c.pr.title}" (${reason}; its Session is closed). Its branch is kept.`,
          );
          done.push(`closed ${n} (${reason}; branch kept)`);
        }
      } catch (err) {
        const why = (err as Error).message.slice(0, 160);
        if (c.action.kind === 'update-branch') {
          // GitHub wouldn't (a conflict it found, a rule): the Session does it next tick.
          saveMemory(workspaceId, c.url, { ...getMemory(c.url), updateFailedHead: c.pr.headSha ?? null }, this.now());
          done.push(`couldn't update ${n} on GitHub (${why}); its Session gets it next`);
        } else done.push(`couldn't ${c.action.kind === 'rerun' ? 're-run checks on' : 'close'} ${n}: ${why}`);
      }
    }
    for (const g of plan.fixes) {
      const items = g.items.map((c) => ({ pr: c.pr, code: (c.action as { code: SweepFixCode }).code, row: c.row, ...(c.detail ? { detail: c.detail } : {}) }));
      const out = await this.deps.fix(workspaceId, items, g.reopen);
      const sent = out.filter((r) => r.status === 'fixing' || r.status === 'waiting');
      for (const c of g.items)
        if (c.reviewIds?.length && sent.some((r) => r.prUrl === c.url)) markSent(c.reviewIds, c.url, { verdict: 'fix' }, this.now());
      const who = sent[0]?.sessionName ?? g.owner.live?.name ?? 'its Session';
      for (const r of sent)
        note(r.prUrl, `Asked ${who} to ${r.code === 'conflicts' ? 'fix the conflicts' : r.code === 'behind' ? 'update the stale branch' : r.code === 'changes-requested' ? 'address the review' : 'fix the checks'}`, 'working');
      if (sent.length) done.push(`${g.reopen ? 'reopened' : 'asked'} ${who} to fix ${sent.map((r) => `#${r.prUrl.split('/').pop()} (${r.code})`).join(', ')}`);
    }
    for (const c of plan.gone) {
      // Once a day per PR: the Workspace agent was told; it decides.
      const last = getMemory(c.url).last;
      if (last?.text.startsWith('Handed to the Workspace agent') && this.now() - last.at < 86_400_000) continue;
      note(c.url, 'Handed to the Workspace agent (no Session to fix it)', 'warning');
      done.push(
        `#${c.pr.number} (${c.url}) has ${(c.action as { code: SweepFixCode }).code} and no Session here to fix it: start one fix Session on its branch ${c.pr.head ?? ''}`.trim(),
      );
    }
    done.push(...decided);
    for (const o of raisedInfra) done.push(`GitHub Actions can't start jobs for ${o} (billing, a spending limit or no runner), so its failed checks are not code failures: nothing is re-run or sent to Sessions, and one card tells the user`);
    if (done.length) this.deps.changed();
    const deferred = plan.deferred.length ? ` ${plan.deferred.length} more wait for the next check (a Session is busy, or the caps).` : '';
    const message = done.length ? `${done.join('; ')}.${deferred} Merging stays the user's: don't merge_pr these; the Merge button is on each row.` : null;
    const summary = done.length
      ? `${done.length} action${done.length === 1 ? '' : 's'}: ${done.join('; ')}`.slice(0, 200)
      : `${rows.length} open PR${rows.length === 1 ? '' : 's'} checked; nothing to do${waits.length ? ` (${waits.join(', ')} still being worked out by GitHub)` : ''}`;
    return { message, summary, done };
  }
}

/** Review reads (and their model calls) per tick, across the Workspace. */
export const TRIAGE_PER_TICK = 3;

/** A review triaged as a fix but not sent yet (the Session was busy, or the caps). */
function hasPendingFix(url: string): boolean {
  return !!db.prepare(`SELECT 1 FROM pr_review_triage WHERE pr_url = ? AND status = 'new' LIMIT 1`).get(url.toLowerCase());
}

/** A nudge after a PR event waits at least this long after the last run. */
export const NUDGE_MIN_MS = 5 * 60_000;
