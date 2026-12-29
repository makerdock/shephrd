import { test } from 'node:test';
import assert from 'node:assert/strict';
import type { OutcomeDelivery, RequestRecord } from '@shephrd/shared';
import { type ClosePr, OutcomeError, ownPrs, applyDecision, applyDelivery, autoCloseReason, awaitingUser, closeReady, decisionPrompt, outcomeFooter, readDelivery } from './outcomes.ts';
import { REPORTING_FOOTER, briefFor, KIND_BRIEF } from './sessions.ts';
import { heuristic, type SessionFacts } from './health.ts';

// Pure: no herdr, no gh, no model. Runs under `npm test` (a temp SHEPHRD_DATA_DIR, since sessions.ts opens the db).
const T0 = Date.parse('2026-11-23T12:00:00Z');
const MIN = 60_000;

const request = (over: Partial<RequestRecord> = {}): RequestRecord => ({
  id: 'req_cb9f7f56',
  workspaceId: 'ws',
  text: 'TestFlight link for the iPhone build',
  prompt: null,
  status: 'in-progress',
  sessions: [{ orchestratorId: 'ws:t1', paneId: 'ws:p1', label: 'TestFlight upload' }],
  prs: [],
  createdAt: T0,
  updatedAt: T0,
  ...over,
});
const merged = (n: number, base = 'main'): ClosePr => ({ url: `https://github.com/acme/app/pull/${n}`, number: n, state: 'merged', base });
const open = (n: number): ClosePr => ({ url: `https://github.com/acme/app/pull/${n}`, number: n, state: 'open', base: 'main' });
const deliver = (outcome: OutcomeDelivery['outcome'], over: Record<string, unknown> = {}) =>
  readDelivery({ summary: 'Done', ...(outcome === 'plan' ? { artifactId: 'art-0123456789ab' } : outcome === 'ops' ? { link: 'https://testflight.apple.com/join/AbC123', details: '0.1.0 (42)' } : {}), ...over }, outcome, 'ws:t1', T0);

// ---- The bug from req_cb9f7f56 --------------------------------------------------------------

test('an ops Session whose supporting PR merged is NOT closed: only its own delivery closes it', () => {
  const r = request({ outcome: 'ops', prs: [{ url: merged(19).url, number: 19, title: 'fix: signing for TestFlight' }] });
  assert.equal(autoCloseReason('ops', r, [merged(19)], 'main'), null);
  // The same PR merging on a pr Session does close it (the original rule is unchanged).
  assert.match(autoCloseReason('pr', r, [merged(19)], 'main') ?? '', /#19 merged to main/);
  // Delivering the TestFlight link (verified) is what makes it closable, and marks its request done.
  applyDelivery(r, deliver('ops'));
  assert.equal(r.status, 'done');
  assert.match(autoCloseReason('ops', r, [merged(19)], 'main') ?? '', /delivered and verified/);
});

test('a plan Session whose supporting PR merged is NOT closed, and closes only once the user approves', () => {
  const r = request({ outcome: 'plan' });
  assert.equal(autoCloseReason('plan', r, [merged(7)], 'main'), null);
  applyDelivery(r, deliver('plan'));
  assert.equal(r.status, 'review', 'a delivered plan waits on the user');
  assert.equal(autoCloseReason('plan', r, [merged(7)], 'main'), null, 'delivered is not approved');
  applyDecision(r, 'approve', null, T0);
  assert.equal(r.status, 'done');
  assert.equal(autoCloseReason('plan', r, [merged(7)], 'main'), 'its plan was approved');
});
const f = (over: Partial<SessionFacts>): SessionFacts => ({
  id: 'ws:t1', workspaceId: 'ws', name: 'TestFlight upload', isSession: true, status: 'idle', needsYou: false, prompt: null,
  stillRunning: null, plan: null, workers: '', activity: [], lastActivityLineAt: 0, commits: 0, pushes: 0, testRuns: 0,
  failedTests: 0, prs: [], unsaved: [], quietMs: 30 * MIN, lastReply: null, leadAlive: true, agentDied: null, outcome: 'pr', delivery: null, decision: null,
  ...over,
});


test('the health check never calls an ops/plan Session done because a supporting PR landed', () => {
  const landed = [{ url: merged(19).url, number: 19, state: 'merged' as const, checks: 'passing' as const, mergeable: null, base: 'main' }];
  assert.equal(heuristic(f({ outcome: 'pr', prs: landed })).state, 'done');
  for (const outcome of ['ops', 'plan'] as const) {
    const c = heuristic(f({ outcome, prs: landed }));
    assert.equal(c.state, 'stuck', outcome);
    assert.match(c.action, /deliver/);
    assert.doesNotMatch(c.action, /open the PR|close_session/);
  }
  // No PR and unsaved notes is not "stuck: commit, push, PR" for an answer Session that is still working on it.
  const a = heuristic(f({ outcome: 'answer', unsaved: ['2 uncommitted files'], quietMs: 5 * MIN }));
  assert.notEqual(a.state, 'stuck');
  // Delivered and waiting on the user's call → waiting; acknowledged → done.
  const d = deliver('plan');
  assert.equal(heuristic(f({ outcome: 'plan', delivery: d })).state, 'waiting');
  assert.equal(heuristic(f({ outcome: 'answer', delivery: deliver('answer') })).state, 'done');
  assert.equal(heuristic(f({ outcome: 'plan', delivery: d, decision: { kind: 'request-changes', note: 'cut scope' }, quietMs: 30 * MIN })).state, 'stuck');
});

// ---- Rules -----------------------------------------------------------------------------------

test('a pr Session still needs every PR merged into main, none open', () => {
  assert.equal(autoCloseReason('pr', null, [], 'main'), null);
  assert.equal(autoCloseReason('pr', null, [merged(1), open(2)], 'main'), null);
  assert.equal(autoCloseReason('pr', null, [merged(1, 'release')], 'main'), null);
});

test('an open supporting PR keeps even a delivered ops Session open', () => {
  const r = applyDelivery(request({ outcome: 'ops' }), deliver('ops'));
  assert.equal(autoCloseReason('ops', r, [open(20)], 'main'), null);
});

test('ops: a step left for the user waits; Done closes, Retry reopens the work', () => {
  const r = applyDelivery(request({ outcome: 'ops' }), deliver('ops', { link: undefined, details: undefined, command: 'asc builds submit --build 42' }));
  assert.equal(r.status, 'review');
  assert.equal(closeReady(r), null);
  assert.ok(awaitingUser(r));
  const retry = applyDecision(r, 'retry', 'upload failed: missing export compliance', T0);
  assert.equal(r.status, 'in-progress');
  assert.match(decisionPrompt(r.delivery!, retry) ?? '', /missing export compliance/);
  assert.equal(closeReady(r), null);
  applyDelivery(r, deliver('ops'));
  assert.equal(r.decision, null, 'a new delivery asks again');
  applyDecision(r, 'done', null, T0);
  assert.ok(closeReady(r));
});

test('answer: delivered is done; Got it only archives the card', () => {
  const r = applyDelivery(request({ outcome: 'answer' }), deliver('answer'));
  assert.equal(r.status, 'done');
  assert.ok(closeReady(r));
  assert.ok(awaitingUser(r), 'the card stays until Got it');
  assert.equal(decisionPrompt(r.delivery!, applyDecision(r, 'acknowledge', null, T0)), null);
  assert.equal(awaitingUser(r), false);
});

test('readDelivery checks the payload against the declared outcome', () => {
  const bad = (body: Record<string, unknown>, declared: Parameters<typeof readDelivery>[1], re: RegExp) =>
    assert.throws(() => readDelivery({ summary: 's', ...body }, declared, null, T0), (e: unknown) => e instanceof OutcomeError && e.status === 400 && re.test(e.message));
  bad({}, 'pr', /pr-opened/);
  bad({ outcome: 'answer' }, 'plan', /outcome is plan/);
  bad({ outcome: 'nope' }, 'plan', /one of/);
  bad({}, 'plan', /publish_artifact/);
  bad({}, 'ops', /link, details/);
  bad({ artifactId: '../etc' }, 'plan', /not an artifact id/);
  bad({ link: 'javascript:alert(1)' }, 'ops', /http/);
  assert.throws(() => readDelivery({}, 'answer', null, T0), /summary/);
  // An old Session (no declared outcome, so pr) may still say what it delivered.
  assert.equal(readDelivery({ summary: 'It is X', outcome: 'answer' }, 'pr', null, T0).outcome, 'answer');
  assert.throws(() => applyDecision(applyDelivery(request(), deliver('plan')), 'done', null, T0), /approve or request-changes/);
  assert.throws(() => applyDecision(applyDelivery(request(), deliver('plan')), 'request-changes', ' ', T0), /what to change/);
});

test('briefs and footers follow the outcome; pr keeps the original wording', () => {
  assert.equal(outcomeFooter('pr'), REPORTING_FOOTER);
  // A pr Session's brief is its kind's, then the visual-proof rule (visual-proof.ts).
  assert.ok(briefFor('feature', 'pr').startsWith(KIND_BRIEF.feature));
  assert.ok(briefFor('bug').startsWith(KIND_BRIEF.bug));
  assert.match(briefFor('feature', 'pr'), /Visual proof is required/);
  assert.match(briefFor('bug'), /before \(the bug\) and an after/);
  assert.doesNotMatch(briefFor('feature'), /before \(the bug\)/);
  for (const o of ['plan', 'ops', 'answer'] as const) {
    assert.match(briefFor('feature', o), new RegExp(`Outcome: ${o}`));
    assert.doesNotMatch(briefFor('feature', o), /Visual proof/);
    assert.match(briefFor('feature', o), /delivered/);
    assert.doesNotMatch(briefFor('feature', o), /open a PR titled/);
    assert.match(outcomeFooter(o), /delivered/);
    assert.doesNotMatch(outcomeFooter(o), /when you open a PR/);
  }
});

test('the approval a live Session gets carries the exact command, who approved and when; the Workspace agent gets the closed-Session variant', async () => {
  const { applyDecision, approvalMessage, decisionPrompt, readDelivery } = await import('./outcomes.ts');
  const d = readDelivery({ summary: 's', command: 'npm install foo' }, 'ops', 'wE:t1');
  const r = { delivery: d, decision: null, status: 'review' } as never;
  const decision = applyDecision(r, 'approve-step', null, Date.UTC(2026, 11, 5, 14, 3));
  const prompt = decisionPrompt(d, decision) ?? '';
  assert.match(prompt, /^\[shephrd approval\] The user approved the step you handed them\. Do it now/);
  assert.ok(prompt.includes('npm install foo') && prompt.includes('2026-12-05T14:03:00.000Z'));
  assert.match(approvalMessage(d, decision, false), /Session that is now closed/);
  assert.equal(decisionPrompt(d, applyDecision({ delivery: d, decision: null, status: 'review' } as never, 'not-now', null)), null);
});

// ---- Sibling Sessions on one request (req_0c397e00: PR #530 merged and closed a Session still building) ----
test('ownPrs: a PR on another Session\'s branch, or only on the shared request, is not this Session\'s', () => {
  const pr = (n: number, head: string | null) => ({ ...merged(n), head });
  const all = [pr(530, 'feat/other-0c39'), pr(531, 'feat/mine-0c39'), pr(532, null)];
  const none = new Set<string>();
  assert.deepEqual(ownPrs(all, { branch: 'feat/mine-0c39', urls: none }).map((p) => p.number), [531]);
  assert.deepEqual(ownPrs(all, { branch: null, urls: none }), [], 'no branch and no record: none is its own');
  assert.deepEqual(ownPrs(all, { branch: 'feat/mine-0c39', urls: new Set([all[2]!.url]) }).map((p) => p.number), [531, 532], 'a PR its harness recorded opening is its own');
});

test('a sibling Session whose own PRs are none is not closed by another Session\'s merged PR', () => {
  const pr = (n: number, head: string) => ({ ...merged(n), head });
  const shared = [pr(530, 'feat/sibling-0c39')];
  const mine = ownPrs(shared, { branch: 'feat/building-0c39', urls: new Set() });
  assert.equal(autoCloseReason('pr', null, mine, 'main', undefined, 'ws:t1N'), null);
  const sibling = ownPrs(shared, { branch: 'feat/sibling-0c39', urls: new Set() });
  assert.match(autoCloseReason('pr', null, sibling, 'main', undefined, 'ws:t2') ?? '', /#530 merged to main/);
});

test('plan approval closes only the Session that delivered the plan, not a sibling still building on the request', () => {
  const r = request({ delivery: deliver('plan'), decision: { kind: 'approve', note: null, at: T0 } });
  assert.equal(r.delivery?.orchestratorId, 'ws:t1');
  assert.equal(autoCloseReason('plan', r, [], 'main', undefined, 'ws:t1'), 'its plan was approved');
  assert.equal(autoCloseReason('plan', r, [], 'main', undefined, 'ws:t1N'), null);
  assert.equal(closeReady(r, 'ws:t1N'), null);
  assert.ok(closeReady(r), 'without a Session id the old behaviour stays (the Needs-you card paths)');
});

test('plan approval does not close the delivering Session while it has an open PR of its own', () => {
  const r = request({ delivery: deliver('plan'), decision: { kind: 'approve', note: null, at: T0 } });
  assert.equal(autoCloseReason('plan', r, [open(9)], 'main', undefined, 'ws:t1'), null);
});

// ---- Plan-first: the declared outcome stays `pr` ----------------------------------------------

test('plan-first pr: its plan delivery keeps outcome pr, and approving it does not close the Session', () => {
  const r = request({ outcome: 'pr', planFirst: true });
  applyDelivery(r, deliver('plan'));
  assert.equal(r.outcome, 'pr');
  assert.equal(r.status, 'review');
  assert.equal(awaitingUser(r), true);
  assert.equal(applyDecision(r, 'approve', null, T0).kind, 'approve');
  assert.equal(r.status, 'in-progress');
  assert.equal(closeReady(r), null);
  assert.equal(autoCloseReason('pr', r, [], 'main'), null);
  assert.match(decisionPrompt(r.delivery!, r.decision!, true) ?? '', /build it now/);
  // it closes when its PR merges, like any pr Session
  assert.match(autoCloseReason('pr', r, [merged(5)], 'main') ?? '', /#5 merged/);
});

test('an explicit plan Session still becomes outcome plan, closes once approved and gets no build message', () => {
  const r = request({ outcome: 'plan' });
  applyDelivery(r, deliver('plan'));
  assert.equal(r.outcome, 'plan');
  const d = applyDecision(r, 'approve', null, T0);
  assert.equal(r.status, 'done');
  assert.equal(closeReady(r), 'its plan was approved');
  assert.equal(decisionPrompt(r.delivery!, d), null);
});

test('health follows the declared outcome of a plan-first pr Session', () => {
  const d = deliver('plan');
  assert.equal(heuristic(f({ outcome: 'pr', delivery: d })).state, 'waiting');
  const approved = heuristic(f({ outcome: 'pr', delivery: d, decision: { kind: 'approve', note: null }, quietMs: 3 * 60 * MIN }));
  assert.notEqual(approved.state, 'done');
  assert.notEqual(approved.state, 'waiting');
});
