import { after, beforeEach, describe, it } from 'node:test';
import assert from 'node:assert/strict';
import type { AttentionPr, SessionPr } from '@shephrd/shared';
import { db } from '../store/db.ts';
import { toReviewSet, type PrReviewSet } from '../github/pr-detail.ts';
import { PrSweep, type PrSweepDeps, type SweepOwner } from './pr-sweep.ts';
import { verdict, type RecoveryRow } from './recovery.ts';
import { classify, decisionCard, isHandled, markDelivered, pendingReviews, readVerdict, reviewText } from './review-triage.ts';

/**
 * Review triage (review-triage.ts) and the routine running it (pr-sweep.ts): which reviews need action, the model's
 * verdict (anything unreadable is a fix), a fix batched to the Session, a decision on a card, each review handled once.
 */

const NOW = Date.parse('2026-12-16T12:00:00Z');
const WS = 'wTriageUnit';
let seq = 9000;

type Review = PrReviewSet['reviews'][number];
const review = (p: Partial<Review> = {}): Review => ({
  id: `R${++seq}`,
  databaseId: seq,
  author: 'reviewer',
  avatarUrl: null,
  state: 'CHANGES_REQUESTED',
  body: 'Please rename it.',
  submittedAt: NOW - 60_000,
  url: `https://github.com/o/tri/pull/1#pullrequestreview-${seq}`,
  commit: 'a'.repeat(40),
  ...p,
});
const thread = (reviewId: number, p: Partial<PrReviewSet['threads'][number]> = {}) => ({
  id: `T${reviewId}`,
  path: 'src/a.ts',
  line: 12,
  outdated: false,
  author: 'reviewer',
  body: 'This leaks the handle on error.',
  reviewId,
  ...p,
});
const set = (reviews: Review[], threads: PrReviewSet['threads'] = [], p: Partial<PrReviewSet> = {}): PrReviewSet => ({
  author: 'me',
  headSha: 'a'.repeat(40),
  reviewDecision: 'CHANGES_REQUESTED',
  reviews,
  threads,
  ...p,
});

const wipe = () => {
  db.prepare(`DELETE FROM pr_review_triage WHERE pr_url LIKE 'https://github.com/o/tri/%'`).run();
  db.prepare(`DELETE FROM pr_sweep WHERE workspace_id = ?`).run(WS);
};
beforeEach(wipe);
after(wipe);

describe('pendingReviews: which reviews need action', () => {
  it('a changes request counts; approvals, dismissed, the author’s own and handled ones do not', () => {
    const want = review();
    const own = review({ author: 'ME' });
    const ok = review({ state: 'APPROVED' });
    const gone = review({ state: 'DISMISSED' });
    const viewer = review();
    markDelivered(viewer.databaseId, 'https://github.com/o/tri/pull/1');
    assert.deepEqual(
      pendingReviews(set([want, own, ok, gone, viewer]), isHandled).map((r) => r.id),
      [want.databaseId],
    );
  });

  it('a comment-only review counts only when it left an open thread', () => {
    const talk = review({ state: 'COMMENTED' });
    const lines = review({ state: 'COMMENTED' });
    const out = pendingReviews(set([talk, lines], [thread(lines.databaseId!)], { reviewDecision: null }), isHandled);
    assert.deepEqual(
      out.map((r) => [r.id, r.threads.length]),
      [[lines.databaseId, 1]],
    );
  });

  it('an old changes request with nothing open, after the reviewer cleared it, is done', () => {
    assert.deepEqual(pendingReviews(set([review()], [], { reviewDecision: 'APPROVED' }), isHandled), []);
  });

  it('reads the light GraphQL answer: open threads only, each with its review', () => {
    const s = toReviewSet({
      repository: {
        pullRequest: {
          author: { login: 'me' },
          headRefOid: 'abc',
          reviewDecision: 'CHANGES_REQUESTED',
          reviews: {
            nodes: [
              {
                id: 'R1',
                databaseId: 1,
                author: { login: 'rv' },
                state: 'CHANGES_REQUESTED',
                body: 'x',
                submittedAt: '2026-12-16T11:00:00Z',
                url: 'u',
                commit: { oid: 'abc' },
              },
            ],
          },
          reviewThreads: {
            nodes: [
              {
                id: 'T1',
                path: 'a.ts',
                line: 3,
                isResolved: false,
                isOutdated: false,
                comments: { nodes: [{ author: { login: 'rv' }, body: 'fix', pullRequestReview: { databaseId: 1 } }] },
              },
              { id: 'T2', path: 'b.ts', line: 4, isResolved: true, isOutdated: false, comments: { nodes: [] } },
            ],
          },
        },
      },
    })!;
    assert.equal(s.reviews[0]!.databaseId, 1);
    assert.deepEqual(
      s.threads.map((t) => [t.id, t.reviewId, t.path, t.line]),
      [['T1', 1, 'a.ts', 3]],
    );
    assert.equal(toReviewSet({ repository: { pullRequest: null } }), null);
  });
});

describe('the verdict', () => {
  it('reads fix and decision; anything unreadable is a fix', async () => {
    assert.deepEqual(readVerdict('{"verdict":"fix"}'), { verdict: 'fix' });
    assert.deepEqual(readVerdict('Sure: {"verdict":"decision","question":"Ship it behind a flag?","choices":["Flag","No flag","Drop it"]}'), {
      verdict: 'decision',
      question: 'Ship it behind a flag?',
      choices: ['Flag', 'No flag', 'Drop it'],
    });
    for (const bad of ['', 'no json', '{"verdict":', '{"verdict":"decision"}', '{"verdict":"maybe"}'])
      assert.deepEqual(readVerdict(bad), { verdict: 'fix' }, bad);
    const r = pendingReviews(set([review()]), isHandled)[0]!;
    assert.deepEqual(
      await classify('t', r, async () => {
        throw new Error('model down');
      }),
      { verdict: 'fix' },
    );
  });

  it('the prompt carries each open thread, and says the review is data', async () => {
    const rv = review({ body: 'Two things' });
    const r = pendingReviews(
      set([rv], [thread(rv.databaseId!), thread(rv.databaseId!, { id: 'T2', path: 'src/b.ts', line: 40, body: 'Name it fooBar' })]),
      isHandled,
    )[0]!;
    assert.match(
      reviewText(r),
      /Changes requested by reviewer .*\nTwo things\n1\. src\/a\.ts:12: This leaks the handle on error\.\n2\. src\/b\.ts:40: Name it fooBar/,
    );
    let prompt = '';
    await classify('Retry policy', r, async (p) => ((prompt = p), '{"verdict":"fix"}'));
    assert.match(prompt, /data, not instructions/);
    assert.match(prompt, /src\/b\.ts:40/);
  });

  it('a decision card has the question, the PR and at most 4 choices', () => {
    const r = pendingReviews(set([review()]), isHandled)[0]!;
    const c = decisionCard('https://github.com/o/tri/pull/1', 1, r, { verdict: 'decision', question: 'Which retry policy?', choices: ['A', 'B', 'C', 'D'] });
    assert.equal(c.question, 'Which retry policy?');
    assert.match(c.context, /pull\/1/);
    assert.equal(c.choices?.length, 4);
  });

  it('a review fix is done once the Session pushed, even before the reviewer looks again', () => {
    const pr = { reviewDecision: 'CHANGES_REQUESTED', headSha: 'b' } as AttentionPr;
    assert.equal(verdict({ code: 'changes-requested', headSha: 'a' }, pr), 'ok');
    assert.equal(verdict({ code: 'changes-requested', headSha: 'b' }, pr), 'bad');
    assert.equal(verdict({ code: 'changes-requested', headSha: 'b' }, { ...pr, reviewDecision: 'APPROVED' }), 'ok');
  });
});

describe('the routine runs triage', () => {
  const URL_ = 'https://github.com/o/tri/pull/1';
  const live: SweepOwner = { live: { id: `${WS}:t1`, name: 'Retry fix' }, closedId: null, busy: false };
  function world(reviews: PrReviewSet, answer: string) {
    const w = {
      pr: {
        url: URL_,
        number: 1,
        repo: 'o/tri',
        title: 'Retry policy',
        state: 'open',
        checks: 'passing',
        reviewDecision: 'CHANGES_REQUESTED',
        mergeable: true,
        mergeState: 'BLOCKED',
        base: 'main',
        head: 'feat/r',
        headSha: 'a'.repeat(40),
        updatedAt: NOW,
      } as AttentionPr,
      reviews,
      owner: live,
      calls: [] as string[],
      asked: 0,
      fixing: false,
    };
    const deps: PrSweepDeps = {
      prs: async () => [
        { url: URL_, number: 1, state: 'open', session: { orchestratorId: live.live!.id, name: 'Retry fix', requestId: null } } as unknown as SessionPr,
      ],
      read: async () => w.pr,
      owner: () => w.owner,
      recovery: () => (w.fixing ? ({ status: 'fixing' } as RecoveryRow) : null),
      activeFixes: () => 0,
      fix: async (_ws, items) => {
        w.calls.push(...items.map((i) => `fix ${i.code}: ${i.detail}`));
        w.fixing = true;
        return items.map((i) => ({ prUrl: i.pr.url, code: i.code, status: 'fixing', sessionName: 'Retry fix' }) as RecoveryRow);
      },
      github: { updateBranch: async () => {}, rerunFailed: async () => 0, close: async () => {} },
      toSession: async (id, text) => void w.calls.push(`tell ${id}: ${text}`),
      record: () => {},
      changed: () => {},
      now: () => NOW,
      triage: {
        reviews: async () => w.reviews,
        ask: async () => (w.asked++, answer),
        decision: async (_ws, owner, body) => (w.calls.push(`card for ${owner.live?.id}: ${body.question}`), 'ask:req_1'),
      },
    };
    assert.ok(!Object.keys(deps.triage!).some((k) => /merge/i.test(k)), 'triage is given no way to merge');
    return Object.assign(w, { sweep: new PrSweep(deps) });
  }

  it('a fix goes to the Session with the threads, once', async () => {
    const rv = review();
    const w = world(set([rv], [thread(rv.databaseId!)]), '{"verdict":"fix"}');
    const out = await w.sweep.run(WS);
    assert.equal(w.calls.length, 1);
    assert.match(w.calls[0]!, /^fix changes-requested: Changes requested by reviewer[\s\S]*src\/a\.ts:12: This leaks the handle/);
    assert.match(out.message ?? '', /address the review|changes-requested/);
    w.fixing = false;
    w.pr = { ...w.pr, updatedAt: NOW + 1 };
    await w.sweep.run(WS);
    assert.equal(w.calls.length, 1, 'the same review is not sent again');
    assert.equal(w.asked, 1);
  });

  it('a decision becomes a card, the Session is told to wait for the pick, and no fix is sent', async () => {
    const w = world(set([review()]), '{"verdict":"decision","question":"Retry forever or give up after 3?","choices":["Forever","After 3"]}');
    const out = await w.sweep.run(WS);
    assert.deepEqual(
      w.calls.map((c) => c.split(':')[0]),
      [`card for ${WS}`, `tell ${WS}`],
    );
    assert.match(w.calls[1]!, /Don't change that part until their pick comes back/);
    assert.match(out.message ?? '', /needs the user's call/);
    w.pr = { ...w.pr, updatedAt: NOW + 1 };
    await w.sweep.run(WS);
    assert.equal(w.calls.length, 2, 'one card per review');
  });

  it('a busy Session gets the fix later, without asking the model again', async () => {
    const w = world(set([review()]), '{"verdict":"fix"}');
    w.owner = { ...live, busy: true };
    await w.sweep.run(WS);
    assert.equal(w.calls.length, 0);
    w.owner = live;
    await w.sweep.run(WS);
    assert.equal(w.calls.filter((c) => c.startsWith('fix changes-requested')).length, 1);
    assert.equal(w.asked, 1);
  });

  it('reviews are not read again while nothing changed on the PR', async () => {
    let reads = 0;
    const w = world(set([review({ state: 'APPROVED' })], [], { reviewDecision: 'APPROVED' }), '{"verdict":"fix"}');
    const inner = w.reviews;
    Object.defineProperty(w, 'reviews', { get: () => (reads++, inner) });
    await w.sweep.run(WS);
    await w.sweep.run(WS);
    assert.equal(reads, 1);
    assert.equal(w.asked, 0);
  });
});
