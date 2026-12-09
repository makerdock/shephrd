import type { AttentionPr, SessionPr } from '@shephrd/shared';
import { readyBlocker } from './merge-gate.ts';

/** Most PRs one Workspace's list carries: the newest by activity. */
export const MAX_SESSION_PRS = 40;

/** Who raised a PR, as far as the ledger, the plan and the transcripts say. */
export interface PrSource {
  orchestratorId: string | null;
  name: string;
  requestId: string | null;
  worker: string | null;
  /** When the source last moved (request update, Session activity): orders PRs GitHub's own `updatedAt` can't place. */
  at: number;
}

/** Keep the more specific source for a PR two places claim: a live Session over a closed one, a Worker's own PR over its Session's mention. */
export function betterSource(a: PrSource | undefined, b: PrSource): PrSource {
  if (!a) return b;
  if (!!b.orchestratorId !== !!a.orchestratorId) return b.orchestratorId ? b : a;
  if (!!b.worker !== !!a.worker) return b.worker ? b : a;
  return b.at > a.at ? b : a;
}

export function toSessionPr(pr: AttentionPr, src: PrSource, mergedAt: number | null): SessionPr {
  return {
    url: pr.url,
    number: pr.number,
    repo: pr.repo,
    title: pr.title,
    state: pr.state,
    checks: pr.checks,
    ready: pr.state === 'open' && readyBlocker(pr) === null,
    blocker: readyBlocker(pr),
    additions: pr.additions,
    deletions: pr.deletions,
    session: { orchestratorId: src.orchestratorId, name: src.name, requestId: src.requestId },
    worker: src.worker,
    mergedAt: pr.state === 'merged' ? mergedAt : null,
    updatedAt: pr.updatedAt ?? null,
  };
}

/** Open (and draft) ones first, ready ones ahead of blocked, then settled; each group newest first. Capped. */
export function orderPrs(prs: readonly SessionPr[], limit = MAX_SESSION_PRS): SessionPr[] {
  const rank = (p: SessionPr) => (p.state === 'merged' || p.state === 'closed' ? 2 : p.ready ? 0 : 1);
  const when = (p: SessionPr) => p.mergedAt ?? p.updatedAt ?? 0;
  return [...prs].sort((a, b) => rank(a) - rank(b) || when(b) - when(a) || (b.number ?? 0) - (a.number ?? 0)).slice(0, limit);
}

/** Run `fn` over `items` with at most `n` in flight (a cold list reads each PR with one `gh` call). */
export async function pool<T, R>(items: readonly T[], n: number, fn: (item: T) => Promise<R>): Promise<R[]> {
  const out: R[] = new Array(items.length);
  let next = 0;
  await Promise.all(
    Array.from({ length: Math.min(n, items.length) }, async () => {
      while (next < items.length) {
        const i = next++;
        out[i] = await fn(items[i]!);
      }
    }),
  );
  return out;
}
