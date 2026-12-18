import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import type { RequestRecord } from '@shephrd/shared';
import { ghEnv } from '../github/gh.ts';
import { db, parseJson } from '../store/db.ts';
import { linkPr, saveRequest } from './ledger.ts';
import { finishPlan } from './plan-registry.ts';

/**
 * A request's status from facts, not from someone remembering to close it.
 *
 * Found on 2026-12-14: 13 requests sat `in-progress` for days after their Sessions were closed. Nine had a merged PR,
 * four an open one (#440–443) that never got a "Needs you" card. Two causes:
 *
 * - A PR reached the ledger only when the transcript poll saw its "Opened PR" record live (`fleet.ts` `pr-opened`). A
 *   record already in the transcript when the server (re)started is primed over, so the PR was never linked, and a
 *   closed Session's PR card comes from the ledger alone.
 * - `closeSession` marked only the request the Session was stamped with as done. A request sent to it later
 *   (`send_to_session`) lists the tab in `sessions` and was never looked at again.
 *
 * So:
 * - **At close** (`sessions.ts` `closeNow`): the Session's PRs (its closed record's, plus the ones whose head is its
 *   branch, `branchPrs`) are linked to every unfinished request that lists the tab.
 * - **`settleStatus`** (pure): a `pr` request whose Sessions are all closed is `review` while a PR is open or unread,
 *   `done` once every PR is merged or closed (or it has none).
 * - **`settleRequests`** (the "Needs you" rebuild, `attention.ts`): applies that rule to a Workspace's unfinished
 *   requests, and for one with no PR linked looks its closed Sessions' branches up once per server run (the backfill).
 *
 * Never touches a request with a live Session, a chat card, one with no Session, or a plan/ops/answer request (those
 * finish on their own delivery, `outcomes.ts`). A Session that is neither live nor recorded closed (its tab vanished)
 * is unknown, and its request is left as it is.
 */

const run = promisify(execFile);

export type PrState = 'open' | 'draft' | 'merged' | 'closed';

/** The PRs (any state) raised from a branch of the repo at `root`. Empty when `gh` can't say. */
export type BranchPrs = (root: string, branch: string) => Promise<string[]>;

export const branchPrs: BranchPrs = async (root, branch) => {
  try {
    const { stdout } = await run('gh', ['pr', 'list', '--head', branch, '--state', 'all', '--limit', '10', '--json', 'url'], { cwd: root, timeout: 15_000, env: ghEnv() });
    const rows = JSON.parse(stdout) as { url?: unknown }[];
    return rows.flatMap((r) => (typeof r.url === 'string' ? [r.url] : []));
  } catch {
    return [];
  }
};

/** Where one of a request's Sessions is now. `unknown`: not in the fleet and never recorded closed. */
export type SessionFate = 'live' | 'closed' | 'unknown';

/**
 * The status an unfinished `pr` request should have, or null to leave it alone. `prStates` has one entry per linked
 * PR; null is a PR `gh` couldn't read, which counts as still open.
 */
export function settleStatus(r: Pick<RequestRecord, 'status' | 'outcome' | 'chat' | 'sessions' | 'prs'>, fates: readonly SessionFate[], prStates: readonly (PrState | null)[]): RequestRecord['status'] | null {
  if (r.status === 'done' || r.status === 'cancelled') return null;
  if (r.chat || (r.outcome && r.outcome !== 'pr')) return null;
  if (!r.sessions.length || fates.some((f) => f !== 'closed')) return null;
  const next = prStates.some((s) => s === null || s === 'open' || s === 'draft') ? 'review' : 'done';
  return next === r.status ? null : next;
}

/** The newest closed record of a tab: its branch and folder, and the tab it was reopened as. */
export function closedRecordOf(tabId: string): { branch: string | null; cwd: string | null; reopenedAs: string | null } | null {
  const row = db
    .prepare(`SELECT json, reopened_as FROM closed_sessions WHERE json_extract(json, '$.orchestratorId') = ? ORDER BY closed_at DESC LIMIT 1`)
    .get(tabId) as { json: string; reopened_as: string | null } | undefined;
  if (!row) return null;
  const cs = parseJson<{ branch?: string | null; cwd?: string | null }>(row.json);
  return { branch: cs.branch ?? null, cwd: cs.cwd ?? null, reopenedAs: row.reopened_as };
}

/** A tab's fate, following a reopened one to the tab it became (a few hops at most). A live tab id always wins. */
export function fateOf(tabId: string, live: ReadonlySet<string>): SessionFate {
  let id = tabId;
  for (let hop = 0; hop < 5; hop++) {
    if (live.has(id)) return 'live';
    const rec = closedRecordOf(id);
    if (!rec) return 'unknown';
    if (!rec.reopenedAs) return 'closed';
    id = rec.reopenedAs;
  }
  return 'unknown';
}

/** Unfinished requests of a Workspace that list this tab among their Sessions. */
export function requestsOfTab(workspaceId: string, tabId: string): RequestRecord[] {
  const rows = db
    .prepare(`SELECT json FROM requests WHERE workspace_id = ? AND json LIKE ? ORDER BY updated_at DESC LIMIT 50`)
    .all(workspaceId, `%"orchestratorId":"${tabId}"%`) as { json: string }[];
  return rows.map((r) => parseJson<RequestRecord>(r.json)).filter((r) => r.status !== 'done' && r.status !== 'cancelled' && r.sessions.some((s) => s.orchestratorId === tabId));
}

export interface SettleDeps {
  /** Tab ids in the fleet right now. */
  live: ReadonlySet<string>;
  /** A PR's state, or null when it can't be read. */
  prState: (url: string) => Promise<PrState | null>;
  /** Whether a PR belongs to this Workspace's repo. */
  inScope: (url: string) => boolean;
  branchPrs?: BranchPrs;
}

/** Requests whose closed Sessions' branches were already looked up in this server run (one `gh` call each, not one per rebuild). */
const lookedUp = new Set<string>();

/**
 * Settle a Workspace's unfinished `pr` requests (see the file comment). Returns the requests it changed. `requests` is
 * the caller's list (the rebuild already has it); `root` is the Workspace's folder, needed only for the branch lookup.
 */
export async function settleRequests(requests: readonly RequestRecord[], root: string | null, deps: SettleDeps): Promise<RequestRecord[]> {
  const changed: RequestRecord[] = [];
  const lookup = deps.branchPrs ?? branchPrs;
  for (const r of requests) {
    if (r.status === 'done' || r.status === 'cancelled' || r.chat || (r.outcome && r.outcome !== 'pr') || !r.sessions.length) continue;
    const fates = r.sessions.map((s) => fateOf(s.orchestratorId, deps.live));
    if (fates.some((f) => f !== 'closed')) continue;
    let linked = false;
    // No PR on record: the Session may have opened one the ledger never saw. Its branch says, once.
    if (!r.prs.length && root && !lookedUp.has(r.id)) {
      lookedUp.add(r.id);
      for (const s of r.sessions) {
        const branch = closedRecordOf(s.orchestratorId)?.branch;
        if (!branch) continue;
        for (const url of await lookup(root, branch)) if (deps.inScope(url) && linkPr(r, url, null)) linked = true;
      }
    }
    const states = await Promise.all(r.prs.map((p) => deps.prState(p.url)));
    const next = settleStatus(r, fates, states);
    if (next) {
      r.status = next;
      if (next === 'done') finishPlan(r.id);
      saveRequest(r);
    }
    if (next || linked) changed.push(r);
  }
  return changed;
}

/** For tests: forget which requests were looked up. */
export function resetSettleLookups() {
  lookedUp.clear();
}
