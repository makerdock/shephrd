import { test } from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { type Classification, type Classifier, type SessionFacts, RESURFACE_MS, decide, quietSince, heuristic, healthRows, readClassification, runHealthCheck } from './health.ts';
import { testFailure } from './activity.ts';

// Runs under `npm test` (a temp SHEPHRD_DATA_DIR). No model, no herdr, no gh: facts and the classifier are injected.
const MIN = 60_000;
const H = 60 * MIN;
const T0 = Date.parse('2026-11-23T12:00:00Z');
const wsId = () => `ws-${randomUUID().slice(0, 8)}`;

function facts(id: string, over: Partial<SessionFacts> = {}): SessionFacts {
  return {
    id,
    workspaceId: 'ws',
    name: `Session ${id}`,
    isSession: true,
    status: 'idle',
    needsYou: false,
    prompt: null,
    stillRunning: null,
    plan: null,
    workers: '',
    activity: [],
    lastActivityLineAt: 0,
    commits: 0,
    pushes: 0,
    testRuns: 0,
    failedTests: 0,
    prs: [],
    unsaved: [],
    quietMs: 30 * MIN,
    lastReply: null,
    leadAlive: true,
    agentDied: null,
    outcome: 'pr',
    delivery: null,
    decision: null,
    ...over,
  };
}

const cls = (state: Classification['state'], reason: string, extra: Partial<Classification> = {}): Classification => ({
  state,
  reason,
  question: null,
  sameAsBefore: false,
  action: state === 'stuck' ? 'send_to_session: fix it' : 'none',
  key: `${state}:${reason}`,
  ...extra,
});

/** A classifier that answers from a script and counts its calls. */
function scripted() {
  let next: Classification | null = null;
  let calls = 0;
  const classify: Classifier = async () => {
    calls++;
    return next;
  };
  return { classify, set: (c: Classification | null) => void (next = c), calls: () => calls };
}

// The facts are this Workspace's own (runHealthCheck drops another Workspace's Sessions; see scope.test.ts).
const check = (ws: string, list: () => SessionFacts[], classify: Classifier, now: number) =>
  runHealthCheck(ws, { collect: async () => list().map((f) => ({ ...f, workspaceId: ws })), classify }, now);

test('an unchanged known blocker (waiting on the user) is not re-reported, and is re-surfaced once after 24 h', async () => {
  const ws = wsId();
  const m = scripted();
  const ask = 'Which GitHub repo should I create it under?';
  m.set(cls('waiting', 'asks which repo', { question: ask }));
  let f = facts('t1', { lastReply: ask });
  const first = await check(ws, () => [f], m.classify, T0);
  assert.match(first.message ?? '', /waiting on the user: "Which GitHub repo/);
  assert.equal(first.summary, '1 waiting on you');

  // Same blocker, re-worded by the model, new facts (it printed something): the model says it's the same → quiet.
  f = { ...f, lastActivityLineAt: T0 + MIN };
  m.set(cls('waiting', 'still asking about the repo', { question: ask, sameAsBefore: true, key: 'waiting:other wording' }));
  const second = await check(ws, () => [f], m.classify, T0 + 2 * H);
  assert.equal(second.message, null);
  assert.equal(second.summary, '1 waiting on you');

  // Facts unchanged: no model call, still quiet, many times over.
  const before = m.calls();
  for (let i = 2; i <= 5; i++) assert.equal((await check(ws, () => [f], m.classify, T0 + i * 2 * H)).message, null);
  assert.equal(m.calls(), before);

  // A day after the last report: one gentle reminder, then quiet again.
  const day = await check(ws, () => [f], m.classify, T0 + RESURFACE_MS);
  assert.match(day.message ?? '', /still waiting on the user \(gentle reminder\)/);
  assert.equal((await check(ws, () => [f], m.classify, T0 + RESURFACE_MS + 2 * H)).message, null);
});

test('moving → stuck is reported once; stuck → moving is reported', async () => {
  const ws = wsId();
  const m = scripted();
  m.set(cls('moving', 'committing'));
  let f = facts('t2', { status: 'working', lastActivityLineAt: T0 });
  assert.equal((await check(ws, () => [f], m.classify, T0)).message, null, 'first sight as moving is quiet');

  f = { ...f, status: 'idle', lastActivityLineAt: T0 + MIN, failedTests: 4 };
  m.set(cls('stuck', 'looping on a failing test', { action: 'send_to_session: read the failure in auth.test.ts and fix the cause' }));
  const stuck = await check(ws, () => [f], m.classify, T0 + 2 * H);
  assert.match(stuck.message ?? '', /is stuck: looping on a failing test\. Do it yourself: send_to_session: read the failure/);

  // Next run, same stuck reason (new facts, so the model runs): quiet.
  f = { ...f, lastActivityLineAt: T0 + 3 * H };
  m.set(cls('stuck', 'looping on a failing test'));
  assert.equal((await check(ws, () => [f], m.classify, T0 + 4 * H)).message, null);

  f = { ...f, status: 'working', lastActivityLineAt: T0 + 5 * H };
  m.set(cls('moving', 'tests pass now, pushed'));
  const again = await check(ws, () => [f], m.classify, T0 + 6 * H);
  assert.match(again.message ?? '', /is moving again: tests pass now/);
});

test('done is reported once', async () => {
  const ws = wsId();
  const m = scripted();
  m.set(cls('done', 'PR #12 merged'));
  let f = facts('t3', { prs: [{ url: 'https://github.com/o/r/pull/12', number: 12, state: 'merged', checks: 'passing', mergeable: null, base: 'main' }] });
  assert.match((await check(ws, () => [f], m.classify, T0)).message ?? '', /is done: PR #12 merged\. close_session it/);
  f = { ...f, lastActivityLineAt: T0 + MIN };
  assert.equal((await check(ws, () => [f], m.classify, T0 + 2 * H)).message, null);
  assert.equal((await check(ws, () => [f], m.classify, T0 + 2 * RESURFACE_MS)).message, null, 'done never re-surfaces');
});

test('the model is not called when the fingerprint is unchanged; a failed call falls back to the heuristic', async () => {
  const ws = wsId();
  const m = scripted();
  m.set(null); // the model fails
  const f = facts('t4', { unsaved: ['2 uncommitted files'], quietMs: 30 * MIN });
  const first = await check(ws, () => [f], m.classify, T0);
  assert.equal(m.calls(), 1);
  assert.match(first.message ?? '', /is stuck: 2 uncommitted files and no open PR/);
  const second = await check(ws, () => [f], m.classify, T0 + 2 * H);
  assert.equal(m.calls(), 1, 'same fingerprint → no model call');
  assert.equal(second.modelCalls, 0);
  assert.equal(second.message, null);
});

test('a crashed pane is never silent, and a Session that went away loses its row quietly', async () => {
  const ws = wsId();
  const m = scripted();
  m.set(cls('moving', 'fine'));
  const gone = facts('t5', { leadAlive: false });
  const out = await check(ws, () => [gone, facts('t6', { status: 'working' })], m.classify, T0);
  assert.match(out.message ?? '', /"Session t5" \[t5\] is stuck: its lead pane is gone/);
  assert.equal(m.calls(), 1, 'the crashed pane skips the model');
  assert.equal(out.summary, '1 moving · 1 stuck');
  const later = await check(ws, () => [facts('t6', { status: 'working' })], m.classify, T0 + 2 * H);
  assert.equal(later.message, null);
  assert.deepEqual(healthRows(ws).map((r) => r.orchestratorId), ['t6']);
});

test('no Sessions: no message', async () => {
  const out = await check(wsId(), () => [], scripted().classify, T0);
  assert.equal(out.message, null);
  assert.equal(out.summary, 'no active Sessions');
});

test('decide: the rules', () => {
  const prev = (state: Classification['state'], key: string, reportedAt: number | null = T0) => ({ state, key, reportedAt, at: T0 });
  const next = (state: Classification['state'], key: string, sameAsBefore = false) => ({ state, key, sameAsBefore });
  assert.equal(decide(null, next('moving', 'a'), T0).report, false);
  assert.equal(decide(null, next('stuck', 'a'), T0).report, true);
  assert.equal(decide(null, next('waiting', 'a'), T0).report, true);
  assert.equal(decide(null, next('done', 'a'), T0).report, true);
  assert.equal(decide(prev('waiting', 'a'), next('moving', 'x'), T0 + H).report, false);
  assert.equal(decide(prev('stuck', 'a'), next('moving', 'x'), T0 + H).why, 'moving-again');
  assert.equal(decide(prev('waiting', 'a'), next('waiting', 'b'), T0 + H).why, 'new-reason');
  assert.equal(decide(prev('waiting', 'a'), next('waiting', 'b', true), T0 + H).report, false);
  assert.equal(decide(prev('waiting', 'a'), next('waiting', 'a'), T0 + RESURFACE_MS).why, 'resurface');
});

test('readClassification parses defensively', () => {
  const c = readClassification('Sure:\n```json\n{"state": "waiting", "reason": "asks", "question": "Merge it?", "sameAsBefore": true, "action": "ask"}\n```');
  assert.equal(c?.state, 'waiting');
  assert.equal(c?.question, 'Merge it?');
  assert.equal(c?.sameAsBefore, true);
  assert.equal(readClassification('{"state": "great"}'), null);
  assert.equal(readClassification('no json here'), null);
  assert.equal(readClassification('{"state": "moving",'), null);
});

test('heuristic: the old sweep rules', () => {
  assert.equal(heuristic(facts('h', { status: 'working' })).state, 'moving');
  assert.equal(heuristic(facts('h', { needsYou: true, prompt: 'Allow rm -rf?' })).question, 'Allow rm -rf?');
  const pr = { url: 'https://github.com/o/r/pull/3', number: 3, base: 'main' } as const;
  assert.match(heuristic(facts('h', { prs: [{ ...pr, state: 'open', checks: 'failing', mergeable: true }] })).reason, /failing checks/);
  assert.match(heuristic(facts('h', { prs: [{ ...pr, state: 'open', checks: 'passing', mergeable: true }] })).action, /merge_pr/);
  assert.equal(heuristic(facts('h', { prs: [{ ...pr, state: 'merged', checks: null, mergeable: null }] })).state, 'done');
  assert.match(heuristic(facts('h', { quietMs: 2 * H })).reason, /idle for over an hour/);
  assert.equal(heuristic(facts('h', { quietMs: MIN })).state, 'moving');
});

test('testFailure: passing summaries and the word "fail" do not count; real failures do', () => {
  // Passing runs (the false positives the old regex fired on).
  assert.equal(testFailure('ℹ tests 25\nℹ suites 0\nℹ pass 25\nℹ fail 0\nℹ cancelled 0\nℹ skipped 0'), null);
  assert.equal(testFailure('pass 25 fail 0'), null);
  assert.equal(testFailure('pass 7 fail 0'), null);
  assert.equal(testFailure('# tests 7\n# pass 7\n# fail 0'), null);
  assert.equal(testFailure('Auto-merging server/src/fleet.ts\nCONFLICT (content): Merge conflict in server/src/fleet.ts\nAutomatic merge failed; fix conflicts and then commit the result.'), null);
  assert.equal(testFailure('Tests:       0 failed, 12 passed, 12 total'), null);
  assert.equal(testFailure('Executed 9 tests, with 0 failures (0 unexpected) in 0.1 seconds'), null);
  assert.equal(testFailure('test result: ok. 4 passed; 0 failed; 0 ignored'), null);
  assert.equal(testFailure('the previous run failed but this one is fine'), null);
  assert.equal(testFailure(undefined), null);
  // Failing runs.
  assert.equal(testFailure('ℹ tests 25\nℹ pass 23\nℹ fail 2'), '2 failed');
  assert.equal(testFailure('# pass 6\n# fail 1'), '1 failed');
  assert.equal(testFailure('Executed 9 tests, with 2 failures (0 unexpected) in 0.3 seconds'), '2 failed');
  assert.equal(testFailure('Tests:       3 failed, 9 passed, 12 total'), '3 failed');
  assert.equal(testFailure(' Test Files  1 failed | 4 passed (5)\n      Tests  2 failed | 30 passed (32)'), '2 failed');
  assert.equal(testFailure('=========== 2 failed, 10 passed in 1.23s ==========='), '2 failed');
  assert.equal(testFailure('  3 passing (20ms)\n  1 failing'), '1 failed');
  assert.equal(testFailure('test result: FAILED. 3 passed; 1 failed; 0 ignored'), '1 failed');
  assert.equal(testFailure('--- FAIL: TestParse (0.00s)\nFAIL\nFAIL\texample.com/pkg\t0.012s'), 'failed');
  assert.equal(testFailure('all good', 1), 'exit code 1');
  assert.equal(testFailure('all good', 0), null);
});

test('quietSince: a missing timestamp is never read as the epoch', () => {
  const now = 1_800_000_000_000;
  assert.equal(quietSince([0, undefined, null], null, now), 0, 'nothing known and no last check: not quiet');
  assert.equal(quietSince([0], now - 120_000, now), 120_000, 'falls back to the last check');
  assert.equal(quietSince([0, now - 60_000], now - 120_000, now), 60_000, 'the newest real stamp wins');
  assert.ok(quietSince([0], null, now) < 29_000_000 * 60_000);
});

test('a delivered ops Session whose pane or agent is gone reads as delivered, not stuck (window or not)', () => {
  const delivery = { outcome: 'ops' as const, command: null, deliveredAt: Date.now() - 2 * MIN };
  for (const over of [{ leadAlive: false }, { agentDied: 'claude exited in its box' }] as unknown as Partial<SessionFacts>[]) {
    for (const deliveredAt of [Date.now() - 2 * MIN, Date.now() - 30 * MIN]) {
      const c = heuristic(facts('wD:t1', { outcome: 'ops', delivery: { ...delivery, deliveredAt }, decision: null, ...over }));
      assert.equal(c.state, 'done', JSON.stringify(over));
    }
  }
  assert.equal(heuristic(facts('wD:t2', { outcome: 'ops', delivery: null, leadAlive: false })).key, 'stuck:pane-gone', 'undelivered and gone is still stuck');
});
