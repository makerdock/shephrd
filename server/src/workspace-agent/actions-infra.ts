import { db } from '../store/db.ts';

/**
 * GitHub Actions infra failures: jobs that never started (an unpaid bill, a spending limit, no runner), as opposed to a
 * check that ran and failed. The PR-ready routine (pr-sweep.ts) treats them as nothing a Session can fix: it neither
 * re-runs the checks nor sends the "fix the checks" recovery, and the user gets ONE card per GitHub owner (not per PR or
 * repo) with the billing link. The card stays until a later check run on one of that owner's PRs actually starts.
 */

/** What one check run on a head commit looked like, as `PrGithub.checkRunFacts` reads it. */
export interface RunFact {
  name: string;
  status: string;
  conclusion: string | null;
  /** Messages of the run's annotations (only read for runs that did not succeed). */
  annotations: string[];
  /** The GitHub App that made the run (`github-actions`, `vercel`…). Only Actions runs are judged; absent counts as Actions. */
  app?: string | null;
  /** Steps of the job that actually executed (not skipped). Absent/null: unknown. 0: the job never started. */
  steps?: number | null;
}

export type InfraKind = 'billing' | 'runner';

export interface ActionsProbe {
  /** Jobs could not start: why (a billing annotation is quoted over the generic `startup_failure` line). */
  infra: { kind: InfraKind; reason: string } | null;
  /** At least one Actions run really ran (so Actions is working again). */
  started: boolean;
  /** At least one Actions run ran and failed for real: the code-fix path still applies next to the infra card. */
  codeFailing: boolean;
}

const BILLING = /recent account payments (?:have )?failed|spending limit|billing issue|payments? (?:have |has )?failed/i;
/** The context that makes a phrase infra: GitHub says the job was never started. A test message alone ("expected spending limit to be 100") is code. */
const NOT_STARTED = /\b(?:was )?not started\b/i;

/** Whether an annotation says the job was never started (billing, a spending limit, no runner). */
export const notStarted = (text: string): boolean => NOT_STARTED.test(text);

const isActions = (r: RunFact) => r.app === undefined || r.app === null || r.app === 'github-actions';

/** Classify one head commit's check runs, pure. Only GitHub Actions runs count (a Vercel check says nothing about Actions). */
export function classifyRuns(runs: readonly RunFact[]): ActionsProbe {
  let infra: ActionsProbe['infra'] = null;
  let generic = false;
  let started = false;
  let codeFailing = false;
  for (const r of runs) {
    if (!isActions(r)) continue;
    const hit = r.annotations.find(notStarted);
    if (r.conclusion === 'startup_failure' || hit) {
      // `startup_failure` first; an annotation with the real reason replaces the generic line.
      if (hit && (!infra || generic || (BILLING.test(hit) && infra.kind !== 'billing'))) {
        infra = { kind: BILLING.test(hit) ? 'billing' : 'runner', reason: hit.slice(0, 300) };
        generic = false;
      } else if (!infra) {
        infra = { kind: 'billing', reason: 'The workflow run failed at startup (startup_failure)' };
        generic = true;
      }
      continue;
    }
    if (r.status === 'in_progress') started = true;
    else if (r.status === 'completed' && r.conclusion && !['cancelled', 'skipped', 'stale'].includes(r.conclusion)) {
      started = true;
      if (r.conclusion === 'failure' || r.conclusion === 'timed_out') codeFailing = true;
    }
  }
  return { infra, started: started && !infra, codeFailing };
}

/** `https://github.com/o/r/pull/3` → `o`; null for anything else. */
export const ownerOf = (prUrl: string): string | null => prUrl.match(/^https:\/\/github\.com\/([\w.-]+)\//)?.[1]?.toLowerCase() ?? null;

export const billingLink = (owner: string): string => `https://github.com/organizations/${owner}/settings/billing/summary`;

db.exec(`CREATE TABLE IF NOT EXISTS actions_infra (owner TEXT PRIMARY KEY, kind TEXT NOT NULL, reason TEXT NOT NULL, prs TEXT NOT NULL, since INTEGER NOT NULL, updated_at INTEGER NOT NULL)`);

export interface InfraRow {
  owner: string;
  kind: InfraKind;
  reason: string;
  prs: string[];
  since: number;
  updatedAt: number;
}

const toRow = (r: { owner: string; kind: string; reason: string; prs: string; since: number; updated_at: number }): InfraRow => ({
  owner: r.owner,
  kind: r.kind as InfraKind,
  reason: r.reason,
  prs: JSON.parse(r.prs) as string[],
  since: r.since,
  updatedAt: r.updated_at,
});

/** A card nobody has refreshed in this long is dropped (its PRs closed, the routine paused). */
export const INFRA_TTL_MS = 48 * 3_600_000;

export function pruneInfra(now = Date.now()): void {
  db.prepare(`DELETE FROM actions_infra WHERE updated_at < ?`).run(now - INFRA_TTL_MS);
}

export function activeInfra(): InfraRow[] {
  return (db.prepare(`SELECT * FROM actions_infra ORDER BY since`).all() as Parameters<typeof toRow>[0][]).map(toRow);
}

export const infraFor = (owner: string): InfraRow | null => activeInfra().find((r) => r.owner === owner) ?? null;

/** One row per owner, whatever the PR or repo: a second PR only joins the list. */
export function raiseInfra(owner: string, kind: InfraKind, reason: string, prUrl: string, now = Date.now()): void {
  const have = infraFor(owner);
  const prs = [...new Set([...(have?.prs ?? []), prUrl])].slice(-20);
  db.prepare(`INSERT OR REPLACE INTO actions_infra (owner, kind, reason, prs, since, updated_at) VALUES (?, ?, ?, ?, ?, ?)`).run(owner, kind, reason, JSON.stringify(prs), have?.since ?? now, now);
}

export function clearInfra(owner: string): boolean {
  return db.prepare(`DELETE FROM actions_infra WHERE owner = ?`).run(owner).changes > 0;
}

/** The informational card for one owner (`system:actions-infra:<owner>`). */
export function infraCardText(r: InfraRow): { title: string; headline: string; summary: string; at: number } {
  const n = r.prs.length;
  const what = r.kind === 'billing' ? 'because of billing or a spending limit' : 'because no runner is available';
  const fix = r.kind === 'billing' ? `Fix it in ${r.owner}'s billing settings: ${billingLink(r.owner)} (a personal account: https://github.com/settings/billing).` : `Check the runners for ${r.owner} on GitHub.`;
  return {
    title: `GitHub Actions can't start jobs for ${r.owner}`,
    headline: `Actions can't start jobs for ${r.owner} ${what}.`,
    summary: `${n} PR${n === 1 ? '' : 's'} of ${r.owner} show failed checks that never ran. GitHub says: "${r.reason}". This is not a code problem, so the PR-ready check isn't re-running checks or asking Sessions to fix them. ${fix} The card goes away when a check run starts.`,
    at: r.since,
  };
}

// ---- The same read for paths outside the PR-ready routine (attention.ts's automatic recovery) --------------------

export interface PrRefLike {
  owner: string;
  name: string;
  number: number;
}

/** Where check runs come from; set in routes.ts (`PrGithub.checkRunFacts`), replaced by tests. Null: never classified. */
export const checkRuns: { fn: ((ref: PrRefLike, sha: string) => Promise<RunFact[]>) | null } = { fn: null };

const PROBE_TTL_MS = 60_000;
const probed = new Map<string, { at: number; probe: ActionsProbe | null }>();

/**
 * Whether a failing PR's head is an Actions infra failure (`infra` set and no `codeFailing`: don't send it to a Session).
 * Raises the owner's card when jobs can't start, clears it when a run started. Null when the runs couldn't be read.
 */
export async function probePr(prUrl: string, sha: string, now = Date.now()): Promise<ActionsProbe | null> {
  const m = prUrl.match(/^https:\/\/github\.com\/([\w.-]+)\/([\w.-]+)\/pull\/(\d+)$/);
  if (!m || !checkRuns.fn) return null;
  const k = `${prUrl}@${sha}`;
  const hit = probed.get(k);
  if (hit && now - hit.at < PROBE_TTL_MS) return hit.probe;
  let probe: ActionsProbe | null = null;
  try {
    probe = classifyRuns(await checkRuns.fn({ owner: m[1]!, name: m[2]!, number: Number(m[3]) }, sha));
  } catch (err) {
    console.error('[actions-infra] check runs unreadable:', (err as Error).message);
  }
  probed.set(k, { at: now, probe });
  const owner = ownerOf(prUrl);
  if (owner && probe?.infra) raiseInfra(owner, probe.infra.kind, probe.infra.reason, prUrl, now);
  else if (owner && probe?.started) clearInfra(owner);
  return probe;
}

// ---- Judging a whole head commit for a merge past failing checks -------------------------------------------------

/** Conclusions of a finished run that make a check "failing" (the same set `attention.ts` `readPr` counts). */
const FAILED = new Set(['failure', 'timed_out', 'startup_failure', 'cancelled', 'action_required']);

export interface InfraOnly {
  /** Every failing check run is a GitHub Actions run that never started, with billing or runner evidence, and at least one exists. */
  only: boolean;
  /** The failing runs judged infra: name and why (the annotation). */
  infra: { name: string; reason: string }[];
  /** Failing runs that are NOT infra (a job that ran and failed, an invalid workflow, a non-Actions app): any one blocks. */
  other: string[];
}

const RUNNER = /no (?:hosted )?runners?\b|runners? (?:is |are )?(?:not available|unavailable)|waiting for a runner/i;
/** An annotation GitHub writes when it refuses to start a job for billing or runner reasons. A test's own text is not enough on its own: see `infraOnlyFailures`. */
const infraEvidence = (text: string): boolean => BILLING.test(text) || (notStarted(text) && RUNNER.test(text));

/**
 * For a merge past failing checks: are ALL the failing runs Actions jobs that never started because of billing or no
 * runner? A run counts only when it is a `github-actions` run with billing/runner evidence in its annotations AND it
 * never started: conclusion `startup_failure`, or no step executed (`steps === 0`). A job that ran steps and failed is
 * a code failure however its annotations read (a step can print "::error::The job was not started…"); a
 * `startup_failure` without billing evidence (an invalid workflow file) is a refusal. Anything else failing (a Vercel
 * check, a timed-out job) lands in `other`.
 */
export function infraOnlyFailures(runs: readonly RunFact[]): InfraOnly {
  const infra: InfraOnly['infra'] = [];
  const other: string[] = [];
  for (const r of runs) {
    if (!r.conclusion || !FAILED.has(r.conclusion)) continue;
    const hit = isActions(r) ? r.annotations.find(infraEvidence) : undefined;
    const neverStarted = r.conclusion === 'startup_failure' || r.steps === 0;
    if (hit && neverStarted) infra.push({ name: r.name, reason: hit.slice(0, 300) });
    else other.push(r.name);
  }
  return { only: infra.length > 0 && other.length === 0, infra, other };
}
