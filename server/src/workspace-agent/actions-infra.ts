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
}

export type InfraKind = 'billing' | 'runner';

export interface ActionsProbe {
  /** Jobs could not start: why. */
  infra: { kind: InfraKind; reason: string } | null;
  /** At least one check run really ran (so Actions is working again). */
  started: boolean;
}

const BILLING = /recent account payments have failed|spending limit/i;
const NOT_STARTED =
  /the job was not started|no (?:hosted )?runners? (?:are |is )?(?:available|online|matching)|(?:hosted )?runners? (?:is |are )?(?:not available|unavailable)|waiting for a runner to come online/i;

/** Whether an annotation says the job was never started (billing, a spending limit, no runner). */
export const notStarted = (text: string): boolean => BILLING.test(text) || NOT_STARTED.test(text);

/** Classify one head commit's check runs, pure. */
export function classifyRuns(runs: readonly RunFact[]): ActionsProbe {
  let infra: ActionsProbe['infra'] = null;
  let started = false;
  for (const r of runs) {
    const hit = r.annotations.find(notStarted);
    if (r.conclusion === 'startup_failure' || hit) {
      if (!infra || (hit && BILLING.test(hit))) {
        const billing = !!hit && BILLING.test(hit);
        infra = {
          kind: billing || r.conclusion === 'startup_failure' ? 'billing' : 'runner',
          reason: (hit ?? 'The workflow run failed at startup (startup_failure)').slice(0, 300),
        };
      }
      continue;
    }
    if (r.status === 'in_progress' || (r.status === 'completed' && r.conclusion && !['cancelled', 'skipped', 'stale'].includes(r.conclusion))) started = true;
  }
  return { infra, started: started && !infra };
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
