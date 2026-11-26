import assert from 'node:assert/strict';
import { describe, test } from 'node:test';
import { feedbackReportText, getFeedback, listFeedback, readFeedbackBody, submitFeedback, triageFeedback, FeedbackError } from './feedback.ts';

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
