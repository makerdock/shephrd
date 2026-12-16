import express, { type Request, type Response } from 'express';
import type { AttentionPr, PrActionResult, PrCtaId, PrCtaPrefs, PrRefreshResult, PrSessionLink, WorkspacePrs } from '@shephrd/shared';
import { GithubError } from '../github/gh.ts';
import type { PrGithub } from '../github/pr-detail.ts';
import { ALL_CTAS, CLIENT_CTAS, actionBlocker, closeEligible, markRerun, markReviewing, prCtas, setCtaPrefs, type CtaFacts } from './pr-ctas.ts';
import { OutcomeError } from './outcomes.ts';
import { PrReviewError, type PrTarget } from './pr-review.ts';

/**
 * The PR row actions (docs/API.md "PR actions"): the buttons a row of the Pull requests list offers in place
 * (`pr-ctas.ts`), run here. Every click is checked again against the PR as read now (`actionBlocker`), so a button the
 * state no longer allows is refused with 409 and the reason, whatever the app showed: the app is never trusted.
 *
 * - `merge`: your click, after a confirm, is the go-ahead; `Attention.mergeListPr` re-reads the PR, holds it to
 *   `mergeBlocker` and the head the row showed. Nothing else in Shephrd merges from here.
 * - `close`: only a draft quiet 14 days or a PR quiet 30 (`closeEligible`); a comment says why, the branch is kept.
 * - `fix-conflicts` / `fix-checks` / `address-review`: the owning Session, through recovery.ts (one claim per PR).
 * - `update-branch` (pinned to the head), `rerun` (once per head), `mark-ready`: GitHub writes as the server's login.
 * - `review`: the Workspace agent is asked to start one reviewer Session that posts a GitHub review (one at a time).
 * - `open` / `open-github` are the app's own and never reach the server.
 *
 * Also the per-PR pins and hides (`PUT …/ctas`) and the PRs section's refresh button (`POST …/pull-requests/refresh`,
 * one read per Workspace at a time, GitHub read again at most every 20 s).
 */

export interface PrActionsDeps {
  /** `PrReview.target`: the PR in the Workspace's own repo, or a 403/404/409. */
  target: (workspaceId: string, number: string, repo?: unknown) => Promise<PrTarget>;
  /** The PR read (at most 15 s old). */
  read: (url: string) => Promise<AttentionPr | null>;
  /** `Attention.ctaFacts` with your saved prefs. */
  facts: (pr: AttentionPr) => CtaFacts;
  merge: (workspaceId: string, url: string, expectedHeadSha: string | null) => Promise<{ message: string; pr: AttentionPr | null }>;
  fix: (
    workspaceId: string,
    url: string,
    code: 'conflicts' | 'checks-failing' | 'changes-requested',
  ) => Promise<{
    message: string;
    pr: AttentionPr | null;
    sentTo: string | null;
  }>;
  github: Pick<PrGithub, 'close' | 'updateBranch' | 'markReady' | 'rerunFailed'>;
  /** `Attention.prSession`: who owns the PR. */
  owner: (workspaceId: string, url: string, head: string | null) => Promise<PrSessionLink | null>;
  /** Tell a live Session something (the owner, after its branch was updated on GitHub). */
  toSession: (orchestratorId: string, text: string) => Promise<void>;
  toWorkspaceAgent: (workspaceId: string, text: string) => Promise<void> | void;
  /** After a write: the PR read again and pushed to cards and lists. */
  changed: (url: string) => Promise<AttentionPr | null>;
  /** The ledger's record of what was done ("Closed #491 …"). */
  record: (workspaceId: string, url: string, text: string) => void;
  /** `Attention.refreshPrs`. */
  refresh: (workspaceId: string) => Promise<WorkspacePrs>;
  now?: () => number;
}

/** A forced re-read of the list is reused for this long. */
export const REFRESH_FLOOR_MS = 20_000;

export class PrActionError extends Error {
  status: number;
  constructor(status: number, message: string) {
    super(message);
    this.status = status;
  }
}

const SHA = /^[0-9a-f]{40}$/i;

export class PrActions {
  private deps: PrActionsDeps;
  private refreshing = new Map<string, Promise<WorkspacePrs>>();
  private refreshed = new Map<string, { at: number; prs: WorkspacePrs }>();

  constructor(deps: PrActionsDeps) {
    this.deps = deps;
  }

  private now() {
    return this.deps.now?.() ?? Date.now();
  }

  /** Run one button on the PR `t`, after checking the PR as read now allows it. */
  async run(t: PrTarget, body: unknown): Promise<PrActionResult> {
    const o = (body ?? {}) as { action?: unknown; expectedHeadSha?: unknown };
    const action = o.action as PrCtaId;
    if (typeof o.action !== 'string' || !ALL_CTAS.includes(action))
      throw new PrActionError(400, `action must be one of ${ALL_CTAS.filter((x) => !CLIENT_CTAS.includes(x)).join(', ')}`);
    if (CLIENT_CTAS.includes(action)) throw new PrActionError(400, `${action} is the app's own button: nothing to run on the server`);
    const sha = o.expectedHeadSha == null || o.expectedHeadSha === '' ? null : String(o.expectedHeadSha);
    if (sha !== null && !SHA.test(sha)) throw new PrActionError(400, 'expectedHeadSha must be a 40-character commit sha');
    const pr = await this.deps.read(t.url);
    if (!pr) throw new PrActionError(502, "Couldn't read the PR from GitHub. Try again.");
    const ref = `#${t.ref.number}`;
    const blocker = actionBlocker(pr, this.deps.facts(pr), action);
    if (blocker) throw new PrActionError(409, blocker);
    if (sha && pr.headSha && sha !== pr.headSha && (action === 'merge' || action === 'update-branch')) {
      throw new PrActionError(409, `${ref} has new commits since you looked. Look at it again first.`);
    }
    const done = async (message: string, sentTo: string | null = null): Promise<PrActionResult> => ({
      ok: true,
      action,
      message,
      pr: await this.deps.changed(t.url),
      sentTo,
    });
    switch (action) {
      case 'merge': {
        const out = await this.deps.merge(t.workspaceId, t.url, sha ?? pr.headSha ?? null);
        return { ok: true, action, message: out.message, pr: out.pr };
      }
      case 'fix-conflicts':
      case 'fix-checks':
      case 'address-review': {
        const code = action === 'fix-conflicts' ? 'conflicts' : action === 'fix-checks' ? 'checks-failing' : 'changes-requested';
        const out = await this.deps.fix(t.workspaceId, t.url, code);
        return {
          ok: true,
          action,
          message: out.message,
          pr: out.pr,
          sentTo: out.sentTo,
        };
      }
      case 'close': {
        const why = closeEligible(pr, this.now());
        if (!why) throw new PrActionError(409, actionBlocker(pr, { now: this.now() }, 'close') ?? 'It can’t be closed from here.');
        await this.deps.github.close(t.ref, `Closed from Shephrd: ${why}. The branch is kept; reopen this PR any time.`);
        this.deps.record(t.workspaceId, t.url, `Closed ${pr.repo ?? ''}${ref} "${pr.title}" from the Pull requests list (${why}); its branch is kept.`);
        return done(`Closed ${ref} (${why}). Its branch is kept.`);
      }
      case 'update-branch': {
        await this.deps.github.updateBranch(t.ref, pr.headSha ?? null);
        const owner = await this.deps.owner(t.workspaceId, t.url, pr.head ?? null);
        if (owner?.live && owner.orchestratorId) {
          await this.deps
            .toSession(
              owner.orchestratorId,
              `[shephrd] ${pr.base || 'main'} was merged into your PR's branch on GitHub (${t.url}, the user's Update branch). Run git pull before your next push.`,
            )
            .catch(() => {});
        }
        return done(`Updating ${ref} with ${pr.base || 'main'} on GitHub.`, owner?.live ? owner.orchestratorId : null);
      }
      case 'rerun': {
        if (!pr.headSha) throw new PrActionError(409, 'Its head commit isn’t known yet. Try again in a moment.');
        const n = await this.deps.github.rerunFailed(t.ref, pr.headSha);
        markRerun(t.url, pr.headSha, this.now());
        return done(
          n
            ? `Re-running ${n} failed check run${n === 1 ? '' : 's'} on ${ref}.`
            : `No failed GitHub Actions run to re-run on ${ref}; its failing check is from elsewhere.`,
        );
      }
      case 'mark-ready': {
        await this.deps.github.markReady(t.ref);
        return done(`${ref} is ready for review.`);
      }
      case 'review': {
        markReviewing(t.url, this.now());
        await this.deps.toWorkspaceAgent(t.workspaceId, reviewAsk(t.url, pr));
        return done(`Asked for a review of ${ref}. Its findings come back as a GitHub review.`, 'workspace-agent');
      }
    }
    throw new PrActionError(400, `${action} can't be run here`);
  }

  /** Save your pins and hides for the PR and answer its buttons as they are now. */
  async setPrefs(t: PrTarget, body: unknown): Promise<{ prefs: PrCtaPrefs; ctas: ReturnType<typeof prCtas> }> {
    let prefs: PrCtaPrefs;
    try {
      prefs = setCtaPrefs(t.url, body, this.now());
    } catch (err) {
      throw new PrActionError(400, (err as Error).message);
    }
    const pr = await this.deps.read(t.url);
    return {
      prefs,
      ctas: pr ? prCtas(pr, { ...this.deps.facts(pr), prefs }) : [],
    };
  }

  /** The refresh button: one forced read per Workspace at a time, reused for `REFRESH_FLOOR_MS`. */
  async refresh(workspaceId: string): Promise<PrRefreshResult> {
    const last = this.refreshed.get(workspaceId);
    if (last && this.now() - last.at < REFRESH_FLOOR_MS) return { prs: last.prs, fresh: false };
    const running = this.refreshing.get(workspaceId);
    if (running) return { prs: await running, fresh: true };
    const p = this.deps.refresh(workspaceId).finally(() => this.refreshing.delete(workspaceId));
    this.refreshing.set(workspaceId, p);
    const prs = await p;
    this.refreshed.set(workspaceId, { at: this.now(), prs });
    return { prs, fresh: true };
  }
}

/** What the Workspace agent is asked when you press Review on a row. */
export function reviewAsk(url: string, pr: AttentionPr): string {
  return [
    `[shephrd] The user pressed Review on ${url} ("${pr.title}") in the Pull requests list.`,
    "Start one reviewer Session for it (spawn_session, outcome answer), unless one is already reviewing this PR. Its brief: review the PR's diff for correctness bugs and the repo's standards; post the findings on GitHub as one review with line comments (REQUEST_CHANGES when something must change, COMMENT otherwise); do not change code, push, approve or merge; deliver a one-line summary.",
    "Do not merge this PR: Merge stays the user's button.",
  ].join('\n');
}

function fail(res: Response, err: unknown) {
  const status =
    err instanceof PrActionError || err instanceof PrReviewError || err instanceof GithubError || err instanceof OutcomeError
      ? (err as { status: number }).status
      : 500;
  res.status(status).json({ error: (err as Error).message });
}

/** The routes, mounted on the API router behind `http/guard.ts` (writes need `X-Shephrd`). Not on the LAN allowlist. */
export function prActionsRouter(svc: PrActions, deps: Pick<PrActionsDeps, 'target'>) {
  const r = express.Router();
  const base = '/workspaces/:id/pull-requests/:number';
  const target = (req: Request) => deps.target(String(req.params.id), String(req.params.number), req.query.repo);
  // Before `:number`, so "refresh" is never read as a PR number.
  r.post('/workspaces/:id/pull-requests/refresh', async (req, res) => {
    try {
      res.json(await svc.refresh(String(req.params.id)));
    } catch (err) {
      fail(res, err);
    }
  });
  r.post(`${base}/actions`, async (req, res) => {
    try {
      res.json(await svc.run(await target(req), req.body));
    } catch (err) {
      fail(res, err);
    }
  });
  r.put(`${base}/ctas`, async (req, res) => {
    try {
      res.json(await svc.setPrefs(await target(req), req.body));
    } catch (err) {
      fail(res, err);
    }
  });
  return r;
}
