import assert from 'node:assert/strict';
import { describe, test } from 'node:test';
import type { AttentionPr } from '@shephrd/shared';
import { feedbackProgress, feedbackReportText, fixRequestFor, getFeedback, listFeedback, readFeedbackBody, submitFeedback, triageFeedback, FeedbackError } from './feedback.ts';

/** The feedback store: submit → list → triage once, with validation refusals. */
describe('feedback reports', () => {
  test('submit, list newest first, and read back', () => {
    const a = submitFeedback({ workspaceId: 'wT', orchestratorId: 'wT:t1', paneId: 'wT:p1', reporter: 'Share links', category: 'stuck', title: 'Loop on tests', details: 'Ran the suite four times, same failure.' });
    const b = submitFeedback({ workspaceId: 'wT', orchestratorId: 'wT:t2', paneId: 'wT:p2', reporter: 'Billing', category: 'weird', title: 'Workers lose env', details: 'Every spawned worker misses its env file.' });
    assert.match(a.id, /^fb-/);
    const list = listFeedback('wT');
    assert.deepEqual(list.map((r) => r.id), [b.id, a.id]);
    assert.equal(getFeedback(a.id)?.status, 'new');
    // Another Workspace's reports are not listed here.
    assert.equal(listFeedback('wOther').length, 0);
  });

  test('validation requires title and details, defaults the category', () => {
    assert.throws(() => readFeedbackBody({ details: 'x' }), /title is required/);
    assert.throws(() => readFeedbackBody({ title: 'x' }), /details is required/);
    assert.equal(readFeedbackBody({ title: 't', details: 'd', category: 'nonsense' }).category, 'other');
    assert.equal(readFeedbackBody({ title: 't', details: 'd', category: 'failing' }).category, 'failing');
  });

  test('triage records the verdict once, with the fix session for valid ones', () => {
    const r = submitFeedback({ workspaceId: 'wT', orchestratorId: 'wT:t1', paneId: 'wT:p1', reporter: 'Share links', category: 'failing', title: 'spawn_worker times out', details: 'Three timeouts in a row.' });
    const triaged = triageFeedback(r.id, 'wT', 'valid', 'Real bug — fix Session started', 'wT:t9');
    assert.equal(triaged.status, 'triaged-valid');
    assert.equal(triaged.sessionId, 'wT:t9');
    // The same verdict again is idempotent; a different one is refused.
    assert.equal(triageFeedback(r.id, 'wT', 'valid', 'again', null).status, 'triaged-valid');
    assert.throws(() => triageFeedback(r.id, 'wT', 'invalid', 'noise', null), /already triaged/);
    // A report of another Workspace, an unknown id, and a missing note are refused.
    assert.throws(() => triageFeedback(r.id, 'wOther', 'invalid', 'noise', null), /No feedback report/);
    assert.throws(() => triageFeedback('fb-nope', 'wT', 'invalid', 'noise', null), FeedbackError);
    const r2 = submitFeedback({ workspaceId: 'wT', orchestratorId: null, paneId: 'wT:p3', reporter: 'X', category: 'other', title: 't', details: 'd' });
    assert.throws(() => triageFeedback(r2.id, 'wT', 'invalid', '  ', null), /note is required/);
  });

  test('the report text carries the id and the triage instructions', () => {
    const r = submitFeedback({ workspaceId: 'wT', orchestratorId: 'wT:t1', paneId: 'wT:p1', reporter: 'Share links', category: 'stuck', title: 'Loop', details: 'details' });
    const text = feedbackReportText(r, 'wT:t1');
    assert.match(text, /Feedback from Share links \[wT:t1\] \(fb-[0-9a-f]+, stuck\): Loop/);
    assert.match(text, /triage_feedback/);
    assert.match(text, /spawn_session/);
  });
});

/** A feedback card follows its fix (feedbackProgress): where the fix is, and when the card can clear itself. */
describe('feedback progress', () => {
  const pr = (n: number, state: 'open' | 'draft' | 'merged' | 'closed') => ({ url: `https://github.com/o/r/pull/${n}`, number: n, repo: 'o/r', title: `PR ${n}`, state }) as AttentionPr;
  const ref = (n: number) => ({ url: `https://github.com/o/r/pull/${n}`, number: n, title: null });
  const reads = (...prs: AttentionPr[]) => (u: string) => prs.find((p) => p.url === u) ?? null;
  const valid = { status: 'triaged-valid' as const, sessionId: 'w1:tJ' };

  test('the fix request is the one whose Sessions include the triaged Session (tab or pane id)', () => {
    const reqs = [
      { id: 'a', sessions: [{ orchestratorId: 'w1:tA', paneId: 'w1:pA', label: 'A' }] },
      { id: 'b', sessions: [{ orchestratorId: 'w1:tJ', paneId: 'w1:pK', label: 'Fix' }] },
    ];
    assert.equal(fixRequestFor('w1:tJ', reqs)?.id, 'b');
    assert.equal(fixRequestFor('w1:pK', reqs)?.id, 'b');
    assert.equal(fixRequestFor('w1:tZ', reqs), null);
    assert.equal(fixRequestFor(null, reqs), null);
  });

  test('untriaged or no fix known: nothing to add', () => {
    assert.deepEqual(feedbackProgress({ status: 'new', sessionId: null }, null, reads()), { resolve: null, line: null });
    assert.deepEqual(feedbackProgress(valid, null, reads()), { resolve: null, line: null });
  });

  test('invalid or duplicate: nothing to fix, the card clears', () => {
    assert.equal(feedbackProgress({ status: 'triaged-invalid', sessionId: null }, null, reads()).resolve, 'triaged');
    assert.equal(feedbackProgress({ status: 'triaged-duplicate', sessionId: null }, null, reads()).resolve, 'triaged');
  });

  test('the fix landed: its request is done, or every PR it opened merged', () => {
    // The case the user hit: fix request done with #246 merged.
    const done = feedbackProgress(valid, { status: 'done', prs: [ref(246)] }, reads(pr(246, 'merged')));
    assert.equal(done.resolve, 'request-done');
    assert.deepEqual(done.resolve && done.prs.map((p) => p.number), [246]);
    assert.equal(feedbackProgress(valid, { status: 'review', prs: [ref(246), ref(247)] }, reads(pr(246, 'merged'), pr(247, 'merged'))).resolve, 'merged');
  });

  test('still underway: the line says where, and an unreadable PR is not counted as merged', () => {
    assert.deepEqual(feedbackProgress(valid, { status: 'in-progress', prs: [] }, reads()), { resolve: null, line: 'Fix: its Session is still working; no PR yet.' });
    assert.deepEqual(feedbackProgress(valid, { status: 'review', prs: [ref(246), ref(247)] }, reads(pr(246, 'merged'), pr(247, 'draft'))), {
      resolve: null,
      line: 'Fix: PR #247 (draft) open, not merged yet.',
    });
    assert.equal(feedbackProgress(valid, { status: 'review', prs: [ref(246)] }, reads()).resolve, null, 'gh could not read it');
    assert.match((feedbackProgress(valid, { status: 'cancelled', prs: [] }, reads()) as { line: string }).line, /cancelled/);
  });
});
