import type { AttentionFailureCode, AttentionFixProblem, AttentionItem, AttentionPr, ChatChoice, ChatRef } from '@shephrd/shared';
import { norm } from './chat-cards.ts';
import { infraFor, ownerOf } from './actions-infra.ts';

/**
 * The Merge quick action on a Needs-you card (`AttentionItem.mergeBlocker`, `POST /attention/merge`). A card that carries
 * a PR offers Merge only when the PR is open, not a draft, has no conflicts and its checks aren't failing; otherwise it
 * names why, and the apps show that as a muted chip instead of the button. Pure, so the feed, the route and the tests
 * agree on one rule.
 *
 * `mergeable: null` (GitHub hasn't worked it out yet) and pending checks don't block: `gh pr merge` refuses those
 * itself when the branch rules need it, and the card shows that error inline.
 */
export function mergeBlocker(pr: AttentionPr): string | null {
  if (pr.state === 'merged') return 'merged';
  if (pr.state === 'closed') return 'closed';
  if (pr.state === 'draft') return 'draft';
  if (pr.mergeable === false || pr.mergeState === 'DIRTY') return 'conflicts';
  if (pr.checks === 'failing') return 'checks failing';
  return null;
}

/**
 * Why an open PR isn't ready to merge, in a few words, or null when Merge would go through (the Pull requests list's
 * "ready" mark). Stricter than `mergeBlocker`, which only names what `gh` can't be asked to try: here a running check, a
 * missing review or a stale branch also count. Settled PRs have no blocker (they are not "not ready").
 */
export function readyBlocker(pr: AttentionPr): string | null {
  if (settled(pr)) return null;
  const hard = mergeBlocker(pr);
  if (hard) return hard;
  if (pr.checks === 'pending') return 'checks running';
  if (pr.reviewDecision === 'CHANGES_REQUESTED') return 'changes requested';
  if (pr.reviewDecision === 'REVIEW_REQUIRED') return 'needs review';
  if (pr.mergeState === 'BEHIND') return 'behind ' + (pr.base || 'main');
  if (pr.mergeState === 'BLOCKED') return 'blocked by branch rules';
  return null;
}

/** `mergeBlocker` of a card whose PR is in another repo and no open Workspace owns that repo. */
export const OTHER_REPO = 'other repo';

/**
 * Sets a PR card's `mergeBlocker` and keeps `merge` in its actions only when nothing blocks it. A merged or closed PR
 * always gets `dismiss` (the card shows "✓ Merged" / "Closed" and is yours to clear). Cards without a PR are left alone.
 */
export function gateMerge(item: AttentionItem): AttentionItem {
  if (!item.pr) return item;
  // The PR isn't in the card's Workspace repo (attention.ts sets it): no state of the PR makes it mergeable from here.
  const blocker = item.mergeBlocker === OTHER_REPO && !settled(item.pr) ? OTHER_REPO : mergeBlocker(item.pr);
  item.mergeBlocker = blocker;
  // Checks fail only because the owner's Actions can't start jobs (billing, runner): the card offers "Merge anyway".
  // A hint from the infra ledger; `POST /attention/merge` with `anyway` re-reads the runs before it lets one through.
  const owner = ownerOf(item.pr.url);
  if (blocker === 'checks failing' && owner && infraFor(owner)) item.mergeInfra = true;
  else delete item.mergeInfra;
  const rest = item.actions.filter((a) => a !== 'merge');
  item.actions = blocker ? rest : ['merge', ...rest];
  if (settled(item.pr) && !item.actions.includes('dismiss')) item.actions = [...item.actions, 'dismiss'];
  return item;
}

/** The PR is finished one way or the other: merged, or closed without merging. */
export const settled = (pr: AttentionPr | null | undefined): boolean => pr?.state === 'merged' || pr?.state === 'closed';

/**
 * One short plain line for a Merge that was refused or failed ("Can't merge: it conflicts with main"), from the PR as
 * read again right after (`pr`, null when it couldn't be read) and what `gh` said (`raw`). Raw `gh` output never goes
 * in this line: it goes in the error's `detail`, which the apps show only under Details.
 */
export function friendlyMergeError(pr: AttentionPr | null, raw: string): string {
  const base = pr?.base || 'main';
  switch (mergeFailureCode(pr, raw)) {
    case 'merged': return 'Already merged.';
    case 'closed': return "Can't merge: the PR was closed.";
    case 'draft': return "Can't merge: it's still a draft.";
    case 'conflicts': return `Can't merge: it conflicts with ${base}.`;
    case 'checks-failing': return "Can't merge: checks are failing.";
    case 'behind': return `Can't merge: it's behind ${base} and needs updating first.`;
    case 'review': return "Can't merge: it needs an approving review.";
    case 'checks-pending': return "Can't merge yet: checks are still running.";
    case 'branch-rules': return `Can't merge: ${base}'s branch rules block it.`;
    case 'auth': return "Can't merge: GitHub sign-in on this Mac needs fixing (gh auth login).";
    case 'network': return "Couldn't reach GitHub. Try again.";
    case 'unreadable': return "Couldn't read the PR from GitHub.";
    default: return "Can't merge right now: GitHub refused it.";
  }
}

/**
 * Why a Merge was refused or failed, from the PR as read again and `gh`'s words: what `friendlyMergeError` words and
 * recovery.ts routes (fix, wait, or yours). `merged`, `closed`, `network` and `unreadable` start no recovery.
 */
export function mergeFailureCode(pr: AttentionPr | null, said: string): Exclude<AttentionFailureCode, 'foreign-repo'> | 'merged' | 'closed' | 'network' | 'unreadable' {
  // The command line names the repo and PR, which would match words below ("auth-service").
  const raw = (mergeDetail(said) ?? '').replace(/https?:\/\/\S+|[\w.-]+\/[\w.-]+#\d+/g, '');
  const blocker = pr ? mergeBlocker(pr) : null;
  if (blocker === 'merged' || blocker === 'closed' || blocker === 'draft') return blocker;
  // What GitHub says about the PR first. `gh` calls every refusal "not mergeable: <reason>", so those words alone mean nothing.
  if (blocker === 'conflicts' || /cannot be cleanly created|merge conflict|has conflicts|conflicts with/i.test(raw)) return 'conflicts';
  if (blocker === 'checks failing') return 'checks-failing';
  if (pr?.mergeState === 'BEHIND' || /not up to date|out of date|behind/i.test(raw)) return 'behind';
  if ((pr?.mergeState === 'BLOCKED' && pr.reviewDecision === 'REVIEW_REQUIRED') || /approving review|review(?:s)? (?:is|are )?required|required review/i.test(raw)) return 'review';
  if (pr?.checks === 'pending' || /status check|checks? (?:are|is) (?:pending|in progress|expected)/i.test(raw)) return 'checks-pending';
  if (pr?.mergeState === 'BLOCKED' || /protected branch|branch protection|base branch policy|\brules?\b/i.test(raw)) return 'branch-rules';
  if (/\bauth(?:entication|orized)?\b|\blog ?in\b|credentials|\btoken\b|HTTP 401/i.test(raw)) return 'auth';
  if (/timed? ?out|ETIMEDOUT|network|could not resolve|error connecting/i.test(raw)) return 'network';
  if (/not mergeable/i.test(raw) && !pr) return 'conflicts';
  return pr ? 'refused' : 'unreadable';
}

/** `gh`'s message without the command line that ran it ("Command failed: gh pr merge … --squash"), for Details. */
export function mergeDetail(raw: string): string | null {
  const text = raw.replace(/^Command failed: gh [^\n]*\n?/, '').trim();
  return (text || raw.trim()).slice(0, 1200) || null;
}

/**
 * What "Fix conflicts" / "Fix checks" sends the card's Session: fix its PR and report when it is mergeable. The PR is
 * named by URL so a Session with several PRs fixes the right one.
 */
export function fixPrompt(problem: AttentionFixProblem, pr: AttentionPr): string {
  const base = pr.base || 'main';
  if (problem === 'conflicts') {
    return `Your PR ${pr.url} conflicts with ${base}. Bring origin/${base} in (fetch, then merge or rebase it into your branch), resolve the conflicts keeping both sides' intent, re-run lint and the tests, push, and report when GitHub shows the PR as MERGEABLE. If the two sides want different behaviour (a product or scope choice, not just code), don't pick: report blocked with 2–4 choices.`;
  }
  return `Look into the failing checks on ${pr.url}: find why they fail, fix it, push, and report when they're green and the PR is mergeable.`;
}

const PR_URL = /^https:\/\/github\.com\/[\w.-]+\/[\w.-]+\/pull\/\d+$/;

/** The GitHub PR URLs among a chat card's refs, in order (a decision or answer that names a PR). */
export function prRefUrls(refs: readonly ChatRef[] | undefined | null): string[] {
  const urls = (refs ?? []).filter((r) => r.kind === 'pr' && r.url && PR_URL.test(r.url)).map((r) => r.url!);
  return [...new Set(urls)];
}

/** Which of a card's PRs to put on it: the first open one, else the first readable one. */
export function pickCardPr(prs: readonly AttentionPr[]): AttentionPr | null {
  return prs.find((p) => p.state === 'open') ?? prs[0] ?? null;
}

/**
 * The pick a decision records when its PR is merged from the card: the choice that says merge ("Merge it", key
 * `merge`), else `reply` (answered outside its choices), so the chat's buttons collapse either way.
 */
export function mergeChoice(choices: readonly ChatChoice[] | undefined | null): string {
  return (choices ?? []).find((c) => /\bmerge\b/.test(norm(`${c.key} ${c.label}`)))?.key ?? 'reply';
}

/**
 * Who approves a PR merge (docs/approval-policy.md). A ticket PR into a fleet root branch (`fleet/…`) is non-destructive
 * and proceeds without asking the user (the Workspace agent approves on their behalf); a merge into main/master (or the
 * repo's default branch) is a hard rule and waits for the user. Unknown bases ask: the safe side.
 */
export function mergeApproval(base: string | null | undefined, defaultBranch = 'main'): 'auto' | 'user' {
  const b = (base ?? '').trim().replace(/^refs\/heads\//, '');
  if (!b || b === 'main' || b === 'master' || b === defaultBranch) return 'user';
  return /^fleet\/[\w./-]+$/.test(b) ? 'auto' : 'user';
}
