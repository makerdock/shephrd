import type { AttentionItem, AttentionPr, ChatChoice, ChatRef } from '@shephrd/shared';
import { norm } from './chat-cards.ts';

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
  if (pr.mergeable === false) return 'conflicts';
  if (pr.checks === 'failing') return 'checks failing';
  return null;
}

/** Sets a PR card's `mergeBlocker` and keeps `merge` in its actions only when nothing blocks it. Cards without a PR are left alone. */
export function gateMerge(item: AttentionItem): AttentionItem {
  if (!item.pr) return item;
  const blocker = mergeBlocker(item.pr);
  item.mergeBlocker = blocker;
  const rest = item.actions.filter((a) => a !== 'merge');
  item.actions = blocker ? rest : ['merge', ...rest];
  return item;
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
