import type { AttentionPr, RequestRecord } from '@shephrd/shared';
import { db } from '../store/db.ts';
import { memoriesOf, remember } from '../memory/memory.ts';
import { getRequest } from './ledger.ts';
import { cardId, norm } from './chat-cards.ts';
import { checkRuns, infraOnlyFailures, ownerOf, type InfraOnly } from './actions-infra.ts';
import { prRefUrls } from './merge-gate.ts';

/**
 * A user-approved merge past GitHub Actions start-up failures. `merge_pr` normally refuses a PR whose checks fail; it may
 * go past them ONLY for a PR the user approved on a card, at the head commit they saw, when every failing check is an
 * Actions job that never started (actions-infra.ts). The approval is written here when the user picks a merge choice on
 * a decision card (`recordApprovalFromDecision`, called by chat-ask.ts `replyToDecision`), never from an agent's
 * argument: `merge_pr` takes no "approved" flag.
 */

db.exec(`CREATE TABLE IF NOT EXISTS merge_approvals (
  repo TEXT NOT NULL, number INTEGER NOT NULL, sha TEXT NOT NULL, card_id TEXT NOT NULL, request_id TEXT NOT NULL,
  workspace_id TEXT NOT NULL, choice TEXT NOT NULL, approved_at INTEGER NOT NULL, passed TEXT, passed_at INTEGER,
  PRIMARY KEY (repo, number, sha))`);
// The head commit a card showed for its PR, stamped each time the card is built (`noteCardHead`): what the user saw.
db.exec(`CREATE TABLE IF NOT EXISTS merge_card_heads (card_id TEXT NOT NULL, url TEXT NOT NULL, sha TEXT NOT NULL, at INTEGER NOT NULL, PRIMARY KEY (card_id, url))`);

/** An approval counts for this long; after it the user is asked again. */
export const APPROVAL_TTL_MS = 24 * 3_600_000;

export function noteCardHead(card: string, url: string, sha: string | null | undefined, now = Date.now()): void {
  if (!sha) return;
  db.prepare(`INSERT OR REPLACE INTO merge_card_heads (card_id, url, sha, at) VALUES (?, ?, ?, ?)`).run(card, url, sha, now);
}

const cardHead = (card: string, url: string): string | null => (db.prepare(`SELECT sha FROM merge_card_heads WHERE card_id = ? AND url = ?`).get(card, url) as { sha: string } | undefined)?.sha ?? null;

export interface MergeApproval {
  repo: string;
  number: number;
  sha: string;
  cardId: string;
  requestId: string;
  workspaceId: string;
  choice: string;
  approvedAt: number;
}

const PR_PARTS = /^https:\/\/github\.com\/([\w.-]+\/[\w.-]+)\/pull\/(\d+)$/;
export function prKey(url: string): { repo: string; number: number } | null {
  const m = url.match(PR_PARTS);
  return m ? { repo: m[1]!.toLowerCase(), number: Number(m[2]) } : null;
}

const toApproval = (r: Record<string, unknown>): MergeApproval => ({
  repo: String(r.repo),
  number: Number(r.number),
  sha: String(r.sha),
  cardId: String(r.card_id),
  requestId: String(r.request_id),
  workspaceId: String(r.workspace_id),
  choice: String(r.choice),
  approvedAt: Number(r.approved_at),
});

/** The approval for exactly this PR at exactly this head commit, else null. */
export function approvalFor(url: string, sha: string, now = Date.now()): MergeApproval | null {
  const k = prKey(url);
  if (!k) return null;
  const row = db.prepare(`SELECT * FROM merge_approvals WHERE repo = ? AND number = ? AND sha = ?`).get(k.repo, k.number, sha);
  const a = row ? toApproval(row as Record<string, unknown>) : null;
  return a && now - a.approvedAt <= APPROVAL_TTL_MS ? a : null;
}

/** Whether the user approved this PR at some other head commit (so the refusal can say the approval went stale). */
export function approvedAtOtherSha(url: string, sha: string): boolean {
  const k = prKey(url);
  return !!k && !!db.prepare(`SELECT 1 FROM merge_approvals WHERE repo = ? AND number = ? AND sha <> ?`).get(k.repo, k.number, sha);
}

/** There is an approval for exactly this head, but it is older than `APPROVAL_TTL_MS`. */
export function approvalExpired(url: string, sha: string, now = Date.now()): boolean {
  const k = prKey(url);
  const row = k ? (db.prepare(`SELECT approved_at FROM merge_approvals WHERE repo = ? AND number = ? AND sha = ?`).get(k.repo, k.number, sha) as { approved_at: number } | undefined) : undefined;
  return !!row && now - row.approved_at > APPROVAL_TTL_MS;
}

/**
 * The user pressed "Merge anyway" on a Needs-you card (`POST /attention/merge` `anyway`): that press approves this PR at the
 * head the card showed, like a merge pick on a decision card. Null when the PR URL or head is unreadable. The caller revokes
 * it (`revokeApproval`) when the gate then refuses, so a refused press leaves no approval behind for `merge_pr`.
 */
export function recordCardApproval(item: { id: string; workspaceId: string; requestId: string | null }, pr: AttentionPr, now = Date.now()): MergeApproval | null {
  const k = prKey(pr.url);
  if (!k || !pr.headSha) return null;
  const a: MergeApproval = { ...k, sha: pr.headSha, cardId: item.id, requestId: item.requestId ?? '', workspaceId: item.workspaceId, choice: 'Merge anyway', approvedAt: now };
  db.prepare(`INSERT OR REPLACE INTO merge_approvals (repo, number, sha, card_id, request_id, workspace_id, choice, approved_at, passed, passed_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, NULL, NULL)`).run(a.repo, a.number, a.sha, a.cardId, a.requestId, a.workspaceId, a.choice, a.approvedAt);
  return a;
}

export function revokeApproval(a: MergeApproval): void {
  db.prepare(`DELETE FROM merge_approvals WHERE repo = ? AND number = ? AND sha = ?`).run(a.repo, a.number, a.sha);
}

/** The head commit the PR was last read at (attention.ts `cachedPr`); set there, so this file never imports it. Only a cross-check: the approval binds to the head the card showed. */
export const headShaOf: { fn: (url: string) => string | null } = { fn: () => null };

const NEGATED = /\b(?:not|no|never|dont|don t|do not|cant|can t|without|cancel|skip|hold|wait|later|instead|rather|unless|stop|undo|revert)\b/;
/** "merge", "merge it", "merge pr #14", "merge anyway", optionally led by one action ("apply migration 0022 and merge PR #14 for me"). */
const POSITIVE_MERGE = /^(?:(?:please )?(?:apply|run|ship|go|yes)\b[\p{L}\p{N}# ]{0,60} and )?(?:yes )?merge(?: it| this| the pr| pr| pull request)?(?: #?\d+)?(?: for me| anyway| now)?$/u;

/**
 * A pick that merges: the chosen choice is an explicit positive merge ("Merge", "Merge #14", "Merge anyway",
 * "Apply migration 0022 and merge PR #14 for me"). Any negation ("Don't merge", "Merge later", "Do not merge yet") never
 * is, nor is a label that merely mentions merging ("Wait for the merge").
 */
export function mergesPick(r: RequestRecord, chosen: string): boolean {
  const c = r.chat?.choices?.find((x) => x.key === chosen);
  if (!c) return false;
  const label = norm(c.label);
  return !NEGATED.test(label) && !NEGATED.test(norm(c.key)) && POSITIVE_MERGE.test(label);
}

/**
 * The user just picked `r.chat.chosen` on a decision card. When it is a merge choice and the card names exactly one PR
 * whose head commit is known, record the approval for that PR at that commit. A card that names several PRs, or no
 * readable head, records nothing (the approval would not be for one exact PR).
 */
export function recordApprovalFromDecision(r: RequestRecord, now = Date.now()): MergeApproval | null {
  const chosen = r.chat?.chosen;
  if (r.chat?.kind !== 'decision' || !chosen || !mergesPick(r, chosen)) return null;
  const urls = prRefUrls(r.chat.refs);
  if (urls.length !== 1) return null;
  const k = prKey(urls[0]!);
  // The head the card showed when it was built. The PR cache must still agree: if it moved since, nothing is approved.
  const sha = cardHead(cardId(r), urls[0]!);
  if (!k || !sha || headShaOf.fn(urls[0]!) !== sha) return null;
  const a: MergeApproval = { ...k, sha, cardId: `ask:${r.id}`, requestId: r.id, workspaceId: r.workspaceId, choice: chosen, approvedAt: now };
  db.prepare(`INSERT OR REPLACE INTO merge_approvals (repo, number, sha, card_id, request_id, workspace_id, choice, approved_at, passed, passed_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, NULL, NULL)`).run(a.repo, a.number, a.sha, a.cardId, a.requestId, a.workspaceId, a.choice, a.approvedAt);
  return a;
}

export type PassVerdict = { ok: true; approval: MergeApproval; infra: InfraOnly['infra'] } | { ok: false; reason: string };

/**
 * May `merge_pr` go past this PR's failing checks? `pr` was read just now. Every condition holds or it is a refusal:
 * (a) an approval for this repo, number and head commit; (b) every failing check run is an Actions start-up failure
 * and no failing check goes unaccounted for (a failing commit status has no run); (c) no required or pending review
 * state, nothing pending; (d) mergeable with no conflicts and a clean-or-unstable merge state.
 */
export async function mayPassInfraFailures(pr: AttentionPr): Promise<PassVerdict> {
  const refusal = (reason: string): PassVerdict => ({ ok: false, reason: `Checks are failing: send the Session to fix them. (${reason})` });
  const sha = pr.headSha;
  if (!sha) return refusal('no head commit to bind an approval to');
  const approval = approvalFor(pr.url, sha);
  if (!approval) {
    if (approvalExpired(pr.url, sha)) return { ok: false, reason: 'The merge approval is older than 24 hours and no longer counts. Ask the user again on a card.' };
    return approvedAtOtherSha(pr.url, sha)
      ? { ok: false, reason: 'The user approved this merge for an earlier commit; the head changed since, so that approval no longer counts. Ask the user again on a card.' }
      : refusal('the user has not approved merging this PR on a card');
  }
  const m = pr.url.match(/^https:\/\/github\.com\/([\w.-]+)\/([\w.-]+)\/pull\/(\d+)$/);
  if (!m || !checkRuns.fn) return refusal("the check runs can't be read");
  let runs;
  try {
    runs = await checkRuns.fn({ owner: m[1]!, name: m[2]!, number: Number(m[3]) }, sha);
  } catch {
    return refusal("the check runs can't be read");
  }
  const verdict = infraOnlyFailures(runs);
  if (verdict.other.length) return refusal(`a check did not fail at start-up: ${verdict.other.slice(0, 3).join(', ')}`);
  if (!verdict.only) return refusal('no failing check is a start-up failure');
  const c = pr.checkCounts;
  if (!c || c.pending > 0) return refusal('checks are still running');
  if (c.failing > verdict.infra.length) return refusal('a failing check is not a GitHub Actions run');
  if (pr.mergeable !== true) return { ok: false, reason: 'It has conflicts with its base or is not yet known to be mergeable: send the Session to rebase and push.' };
  if (pr.reviewDecision === 'REVIEW_REQUIRED' || pr.reviewDecision === 'CHANGES_REQUESTED') return refusal('a required review is missing');
  if (!['CLEAN', 'UNSTABLE', 'HAS_HOOKS'].includes(pr.mergeState ?? '')) return refusal(`GitHub's merge state is ${pr.mergeState ?? 'unknown'}, so branch protection is not satisfied`);
  return { ok: true, approval, infra: verdict.infra };
}

/** The sentence written to the squash commit body, the PR comment and the ledger. */
export function passRecord(a: MergeApproval, infra: InfraOnly['infra'], url: string, now = Date.now()): string {
  const checks = infra.map((i) => `${i.name} ("${i.reason.replace(/\s+/g, ' ')}")`).join('; ');
  return `Merged by Shephrd's merge_pr past failing checks that never ran. Approved by the user on card ${a.cardId} at ${new Date(a.approvedAt).toISOString()} for head ${a.sha}. Treated as infrastructure failures (github-actions jobs GitHub did not start: billing or runner message, startup_failure or zero steps run): ${checks}. No check failed for a code reason. PR ${url}, merged ${new Date(now).toISOString()}.`;
}

/** Writes the use to the approval row and to memory (the ledger the Workspace agent recalls). */
export function recordPass(a: MergeApproval, infra: InfraOnly['infra'], url: string, now = Date.now()): string {
  const text = passRecord(a, infra, url, now);
  db.prepare(`UPDATE merge_approvals SET passed = ?, passed_at = ? WHERE repo = ? AND number = ? AND sha = ?`).run(JSON.stringify(infra), now, a.repo, a.number, a.sha);
  remember({ kind: 'note', ref: url, workspaceId: a.workspaceId, text });
  return text;
}

const EVIDENCE = /\b(?:tests?|lint|typecheck|tsc|build|swift)\b[^.\n]{0,120}\b(?:pass|passed|passing|green|ok|clean|succe\w+)\b|\b(?:pass|passed|green)\b[^.\n]{0,60}\b(?:tests?|lint|typecheck|build)\b/i;

/** What the Session(s) behind a card reported about local test runs, or null when nothing mentions them. */
export function localEvidence(r: RequestRecord | null, orchestratorId: string | null, workspaceId: string): string | null {
  const ids = new Set([...(orchestratorId ? [orchestratorId] : []), ...(r?.sessions ?? []).map((s) => s.orchestratorId)]);
  const found: string[] = [];
  for (const id of ids) {
    for (const m of memoriesOf('report', id, workspaceId, 0, 10).reverse()) {
      const hit = m.text.split(/\n|(?<=\.)\s/).find((s) => EVIDENCE.test(s));
      if (hit) found.push(hit.replace(/\s+/g, ' ').trim().slice(0, 240));
      if (found.length) break;
    }
    if (found.length) break;
  }
  return found[0] ?? null;
}

/**
 * The line a merge card shows up front when the PR's checks only fail because Actions couldn't start, so the approval is
 * informed. Null when the PR's checks aren't failing, a failure is real, or the runs can't be read.
 */
export async function ciNote(pr: AttentionPr, requestId: string | null, orchestratorId: string | null, workspaceId: string): Promise<string | null> {
  const m = pr.url.match(/^https:\/\/github\.com\/([\w.-]+)\/([\w.-]+)\/pull\/(\d+)$/);
  if (pr.checks !== 'failing' || !pr.headSha || !m || !checkRuns.fn || !ownerOf(pr.url)) return null;
  try {
    const v = infraOnlyFailures(await checkRuns.fn({ owner: m[1]!, name: m[2]!, number: Number(m[3]) }, pr.headSha));
    if (!v.only) return null;
    const why = /runner/i.test(v.infra[0]!.reason) && !/payment|spending|billing/i.test(v.infra[0]!.reason) ? 'Actions runner unavailable' : 'Actions billing block';
    const ev = localEvidence(requestId ? getRequest(requestId) : null, orchestratorId, workspaceId);
    return `CI did not run (${why}); local results: ${ev ?? 'none reported by the Session for this PR'}.`;
  } catch {
    return null;
  }
}
