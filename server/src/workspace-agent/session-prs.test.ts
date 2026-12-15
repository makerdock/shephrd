import { test } from 'node:test';
import assert from 'node:assert/strict';
import type { AttentionPr, ChatMessage } from '@shephrd/shared';
import { betterSource, openedPrUrls, orderPrs, pool, toSessionPr, type PrSource } from './session-prs.ts';
import { readyBlocker } from './merge-gate.ts';

const pr = (o: Partial<AttentionPr> = {}): AttentionPr => ({
  url: 'https://github.com/a/b/pull/1', number: 1, repo: 'a/b', title: 't', additions: 1, deletions: 2, author: 'x', state: 'open',
  checks: 'passing', reviewDecision: null, mergeable: true, mergeState: 'CLEAN', updatedAt: 10, ...o,
});
const src: PrSource = { orchestratorId: 't1', name: 'S', requestId: 'req_1', worker: null, at: 1 };

test('readyBlocker names what stops an open PR, and nothing for a clean or settled one', () => {
  assert.equal(readyBlocker(pr()), null);
  assert.equal(readyBlocker(pr({ state: 'merged' })), null);
  assert.equal(readyBlocker(pr({ state: 'draft' })), 'draft');
  assert.equal(readyBlocker(pr({ checks: 'failing' })), 'checks failing');
  assert.equal(readyBlocker(pr({ checks: 'pending' })), 'checks running');
  assert.equal(readyBlocker(pr({ mergeable: false })), 'conflicts');
  assert.equal(readyBlocker(pr({ reviewDecision: 'REVIEW_REQUIRED' })), 'needs review');
  assert.equal(readyBlocker(pr({ mergeState: 'BEHIND', base: 'main' })), 'behind main');
});

test('toSessionPr marks only a clean open PR ready, and merge time only on merged ones', () => {
  assert.equal(toSessionPr(pr(), src, 5).ready, true);
  assert.equal(toSessionPr(pr(), src, 5).mergedAt, null);
  const m = toSessionPr(pr({ state: 'merged' }), src, 5);
  assert.deepEqual([m.ready, m.blocker, m.mergedAt], [false, null, 5]);
  assert.equal(toSessionPr(pr({ checks: 'failing' }), src, null).blocker, 'checks failing');
});

test('orderPrs: ready, then blocked, then settled; newest first inside each; capped', () => {
  const mk = (n: number, o: Partial<AttentionPr>, at = n) => toSessionPr(pr({ number: n, url: `u${n}`, updatedAt: at, ...o }), src, at);
  const list = [mk(1, { state: 'merged' }), mk(2, { checks: 'failing' }), mk(3, {}), mk(4, { state: 'closed' }, 100), mk(5, {}, 50)];
  assert.deepEqual(orderPrs(list).map((p) => p.number), [5, 3, 2, 4, 1]);
  assert.equal(orderPrs(list, 2).length, 2);
  assert.deepEqual(orderPrs([]), []);
});

test('betterSource prefers a live Session, then a Worker, then the newer', () => {
  const closed: PrSource = { ...src, orchestratorId: null, at: 9 };
  assert.equal(betterSource(closed, src), src);
  assert.equal(betterSource(src, closed), src);
  const worker = { ...src, worker: 'api' };
  assert.equal(betterSource(src, worker), worker);
  assert.equal(betterSource(undefined, src), src);
});

test('betterSource: the Session whose harness recorded opening the PR wins over a newer plan or ledger claim', () => {
  const author: PrSource = { ...src, orchestratorId: 't-author', at: 1, opened: true };
  const louder: PrSource = { ...src, orchestratorId: 't-review', at: 99 };
  assert.equal(betterSource(author, louder), author);
  assert.equal(betterSource(louder, author), author);
  assert.equal(betterSource(author, { ...louder, worker: 'api' }), author);
});

test('openedPrUrls takes the harness "Opened PR" records only, never a link in a message', () => {
  const a = 'https://github.com/a/b/pull/1';
  const b = 'https://github.com/a/b/pull/2';
  const messages: ChatMessage[] = [
    { id: `pr:${a}:5`, role: 'system', text: 'Opened PR #1', prUrl: a, ts: 5 },
    { id: `pr:${a}:6`, role: 'system', text: 'Opened PR #1', prUrl: a, ts: 6 },
    { id: 'cx:1', role: 'assistant', text: `I reviewed ${b}`, prUrl: b, ts: 7 },
    { id: 'sys:1', role: 'system', text: `merged ${b}`, ts: 8 },
  ];
  assert.deepEqual(openedPrUrls(messages), [a]);
});

test('pool never runs more than n at once and keeps the order', async () => {
  let live = 0;
  let peak = 0;
  const out = await pool([1, 2, 3, 4, 5, 6, 7], 3, async (x) => {
    peak = Math.max(peak, ++live);
    await new Promise((r) => setTimeout(r, 5));
    live--;
    return x * 2;
  });
  assert.deepEqual(out, [2, 4, 6, 8, 10, 12, 14]);
  assert.ok(peak <= 3);
});

test('closedPrsOf: plan, request and opened PRs once each; cached state beats the plan, the plan beats `open`', async () => {
  const { closedPrsOf } = await import('./session-prs.ts');
  const u = (n: number) => `https://github.com/o/r/pull/${n}`;
  const out = closedPrsOf(
    [{ url: u(1), number: 1 }, { url: u(2), number: 2 }],
    [{ url: u(2), number: 2, state: 'approved' }, { url: u(3), number: 3, state: 'merged' }, { url: null, number: 9, state: 'draft' }],
    [u(1), u(4)],
    (url) => (url === u(3) ? { state: 'closed' } : undefined),
  );
  assert.deepEqual(out, [
    { url: u(2), number: 2, state: 'open' },
    { url: u(3), number: 3, state: 'closed' },
    { url: u(1), number: 1, state: 'open' },
    { url: u(4), number: 4, state: 'open' },
  ]);
});
