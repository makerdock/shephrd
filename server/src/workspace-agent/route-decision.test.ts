import assert from 'node:assert/strict';
import { test } from 'node:test';
import { MIN_CONFIDENCE, decideRoute, parseRoute, routeState, shouldAct, titleFor } from './route-decision.ts';

const answers = [
  {
    type: 'choice',
    name: 'command',
    choice: 'worker_local',
    confidence: 0.91,
    probabilities: [
      { value: 'worker_local', probability: 0.91 },
      { value: 'forward', probability: 0.09 },
    ],
  },
  { type: 'choice', name: 'kind', choice: 'feature', confidence: 0.8, probabilities: [] },
  { type: 'predicate', name: 'needs_research', probability: 0.12 },
  {
    type: 'score',
    name: 'complexity',
    score: 0.3,
    probabilities: [
      { value: 0, label: 'trivial', probability: 0.7 },
      { value: 1, label: 'moderate', probability: 0.3 },
    ],
  },
];

test('parseRoute reads a full answer set', () => {
  const d = parseRoute(answers, 'typesafe-ai/jev', 200, 1)!;
  assert.equal(d.command, 'worker_local');
  assert.equal(d.confidence, 0.91);
  assert.equal(d.kind, 'feature');
  assert.equal(d.needsResearch, 0.12);
  assert.equal(d.complexity, 0.3);
  assert.equal(d.source, 'decision-model');
});

test('parseRoute is null without a usable command answer', () => {
  assert.equal(parseRoute([], 'm', 1, 1), null);
  assert.equal(parseRoute(answers.filter((a) => a.name !== 'command'), 'm', 1, 1), null);
  const bad = answers.map((a) => (a.name === 'command' ? { ...a, choice: 'explode' } : a));
  assert.equal(parseRoute(bad, 'm', 1, 1), null);
});

test('parseRoute defaults kind to feature on a missing or unknown kind', () => {
  const d = parseRoute(answers.filter((a) => a.name !== 'kind'), 'm', 1, 1)!;
  assert.equal(d.kind, 'feature');
});

test('shouldAct gates on confidence and non-forward commands', () => {
  assert.equal(shouldAct(parseRoute(answers, 'm', 1, 1)), true);
  const low = answers.map((a) => (a.name === 'command' ? { ...a, confidence: MIN_CONFIDENCE - 0.01 } : a));
  assert.equal(shouldAct(parseRoute(low, 'm', 1, 1)), false);
  const fwd = answers.map((a) => (a.name === 'command' ? { ...a, choice: 'forward', confidence: 0.99 } : a));
  assert.equal(shouldAct(parseRoute(fwd, 'm', 1, 1)), false);
  assert.equal(shouldAct(null), false);
});

test('routeState includes the message and live sessions', () => {
  const s = routeState({ text: 'fix the crash', sessionLines: ['- add dark mode [in-progress, feature]'] });
  assert.match(s, /fix the crash/);
  assert.match(s, /add dark mode/);
  assert.match(routeState({ text: 'hi' }), /none/);
});

test('titleFor trims to one short line', () => {
  assert.equal(titleFor('change the button color'), 'change the button color');
  assert.equal(titleFor('\n\n  spaced out  \nsecond line'), 'spaced out');
  assert.ok(titleFor('x'.repeat(200)).length <= 60);
});

const env = { AI_GATEWAY_API_KEY: 'test-key' } as NodeJS.ProcessEnv;

test('decideRoute is null when disabled or keyless', async () => {
  const fetcher = async () => ({ status: 200, json: { answers } });
  assert.equal(await decideRoute({ text: 'x' }, fetcher, {} as NodeJS.ProcessEnv), null);
  assert.equal(await decideRoute({ text: 'x' }, fetcher, { SHEPHRD_INTAKE_ROUTER: '0', AI_GATEWAY_API_KEY: 'k' } as NodeJS.ProcessEnv), null);
});

test('decideRoute parses a good gateway response', async () => {
  let seenBody = '';
  const fetcher = async (_url: string, init: { body: string }) => {
    seenBody = init.body;
    return { status: 200, json: { answers } };
  };
  const d = await decideRoute({ text: 'fix the login crash' }, fetcher, env);
  assert.equal(d?.command, 'worker_local');
  const sent = JSON.parse(seenBody);
  assert.equal(sent.model, 'typesafe-ai/jev');
  assert.equal(sent.questions.length, 4);
  assert.match(sent.input, /fix the login crash/);
});

test('decideRoute is null on gateway errors and bad shapes, never throws', async () => {
  assert.equal(await decideRoute({ text: 'x' }, async () => ({ status: 402, json: {} }), env), null);
  assert.equal(await decideRoute({ text: 'x' }, async () => ({ status: 200, json: { nope: 1 } }), env), null);
  assert.equal(
    await decideRoute({ text: 'x' }, async () => {
      throw new Error('network down');
    }, env),
    null
  );
});
