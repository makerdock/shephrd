import assert from 'node:assert/strict';
import { test } from 'node:test';
import type { Orchestrator, RouteDecision } from '@shephrd/shared';
import {
  FORWARD_MIN_CONFIDENCE,
  MIN_CONFIDENCE,
  decideRoute,
  fleetLine,
  forwardForRoute,
  forwardNote,
  parseRoute,
  routeState,
  shouldAct,
  shouldForward,
  titleFor,
} from './route-decision.ts';
import { getRequest, newRequest } from './ledger.ts';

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
  assert.equal(sent.questions.length, 5);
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

// ---- forward_to_session (HF-3) ----------------------------------------------------------------------------------

const fleetCtx = [
  { id: 'wT:t1', name: 'auth refactor', kind: 'feature', status: 'working', branch: 'feat/auth' },
  { id: 'wT:t2', name: 'dark mode', kind: 'feature', status: 'idle', branch: 'feat/dark' },
];

/** Answers as the gateway returns them for a forward decision, tunable per test. */
function forwardAnswers(over: { confidence?: number; target?: string | null; omitTarget?: boolean } = {}) {
  const out = answers.map((a) => (a.name === 'command' ? { ...a, choice: 'forward_to_session', confidence: over.confidence ?? 0.9 } : a));
  if (!over.omitTarget) {
    out.push({ type: 'choice', name: 'target_session', choice: over.target === undefined ? 'wT:t1' : (over.target ?? 'none'), confidence: 0.9, probabilities: [] } as never);
  }
  return out;
}

test('parseRoute reads the forward target as the session id, never the name', () => {
  const d = parseRoute(forwardAnswers(), 'm', 1, 1)!;
  assert.equal(d.command, 'forward_to_session');
  assert.equal(d.targetSessionId, 'wT:t1');
});

test('parseRoute leaves a null target on none, a missing answer, or a non-forward command', () => {
  assert.equal(parseRoute(forwardAnswers({ target: 'none' }), 'm', 1, 1)!.targetSessionId, null);
  assert.equal(parseRoute(forwardAnswers({ omitTarget: true }), 'm', 1, 1)!.targetSessionId, null);
  assert.equal(parseRoute(answers, 'm', 1, 1)!.targetSessionId, null);
});

test('shouldForward holds the higher 0.7 bar and demands a target id', () => {
  assert.equal(shouldForward(parseRoute(forwardAnswers({ confidence: FORWARD_MIN_CONFIDENCE }), 'm', 1, 1)), true);
  // Below the bar, however confident the spawn bar would be: the Workspace agent decides.
  const below = parseRoute(forwardAnswers({ confidence: FORWARD_MIN_CONFIDENCE - 0.01 }), 'm', 1, 1);
  assert.equal(shouldForward(below), false);
  assert.equal(shouldAct(below), false);
  // Confident but ambiguous about the target: falls through too.
  assert.equal(shouldForward(parseRoute(forwardAnswers({ target: 'none' }), 'm', 1, 1)), false);
  assert.equal(shouldForward(parseRoute(forwardAnswers({ omitTarget: true }), 'm', 1, 1)), false);
  assert.equal(shouldForward(null), false);
});

test('routeState carries the fleet context by id, fleetLine is compact', () => {
  const s = routeState({ text: 'tell the auth session to use PKCE', fleet: fleetCtx });
  assert.match(s, /wT:t1 "auth refactor" \[feature, working, feat\/auth\]/);
  assert.match(s, /wT:t2 "dark mode"/);
  assert.equal(fleetLine(fleetCtx[0]!), '- wT:t1 "auth refactor" [feature, working, feat/auth]');
  // Fleet context wins over the legacy request lines; without either, none.
  assert.match(routeState({ text: 'x', fleet: fleetCtx, sessionLines: ['- legacy'] }), /wT:t1/);
  assert.doesNotMatch(routeState({ text: 'x', fleet: fleetCtx, sessionLines: ['- legacy'] }), /legacy/);
});

test('decideRoute asks target_session with choices keyed by session id', async () => {
  let seenBody = '';
  const fetcher = async (_url: string, init: { body: string }) => {
    seenBody = init.body;
    return { status: 200, json: { answers: forwardAnswers() } };
  };
  const d = await decideRoute({ text: 'tell the auth session to use PKCE', fleet: fleetCtx }, fetcher, env);
  assert.equal(d?.command, 'forward_to_session');
  assert.equal(d?.targetSessionId, 'wT:t1');
  assert.equal(shouldForward(d), true);
  const sent = JSON.parse(seenBody);
  const q = sent.questions.find((q: { name: string }) => q.name === 'target_session');
  assert.ok(q, 'the target question is asked');
  const values = q.choices.map((c: { value: string }) => c.value);
  assert.deepEqual(values, ['none', 'wT:t1', 'wT:t2']);
  assert.match(q.choices[1].description, /auth refactor/);
  assert.match(sent.input, /wT:t1 "auth refactor"/);
});

test('decideRoute: a confident forward with no fleet match stays a fall-through', async () => {
  const fetcher = async () => ({ status: 200, json: { answers: forwardAnswers({ target: 'none' }) } });
  const d = await decideRoute({ text: 'tell the billing session to retry', fleet: fleetCtx }, fetcher, env);
  assert.equal(d?.command, 'forward_to_session');
  assert.equal(d?.targetSessionId, null);
  assert.equal(shouldForward(d), false);
});

/** An Orchestrator enough for forwardForRoute; delivery is injected, so only identity fields matter. */
function fakeSession(id: string): Orchestrator {
  return { id, workspaceId: 'wT', name: `Session ${id}`, leadPaneId: `${id}-pane`, level: 'project' } as unknown as Orchestrator;
}

function forwardDecision(over: Partial<RouteDecision> = {}): RouteDecision {
  return {
    command: 'forward_to_session',
    confidence: 0.9,
    kind: 'feature',
    complexity: 1,
    needsResearch: 0,
    source: 'decision-model',
    model: 'typesafe-ai/jev',
    latencyMs: 100,
    at: 1,
    targetSessionId: 'wT:t1',
    ...over,
  };
}

test('forwardForRoute delivers with the relay note, records routing, touches the projection', async () => {
  const o = fakeSession('wT:t1');
  const delivered: { prompt?: string; request?: unknown } = {};
  const send = async (_o: Orchestrator, prompt: string, request: { text: string; requestId?: string } | null) => {
    delivered.prompt = prompt;
    delivered.request = request;
    // What the real sendToSession does with the request: one ledger entry per delivery.
    return newRequest(o.workspaceId, request?.text ?? '', prompt).id;
  };
  const touched: string[] = [];
  const states = { touched: (id: string) => (touched.push(id), null) };
  const decision = forwardDecision();
  const requestId = await forwardForRoute(o, 'tell the auth session to use PKCE', decision, { send, states });
  // Delivered exactly the send_to_session way: the relay escape note first, then the user's verbatim words.
  assert.match(delivered.prompt!, /intake router forwarded it directly to you \(0\.90 confidence\)/);
  assert.match(delivered.prompt!, /say so in your reply instead of acting on it/);
  assert.ok(delivered.prompt!.endsWith('tell the auth session to use PKCE'));
  assert.deepEqual(delivered.request, { text: 'tell the auth session to use PKCE' });
  // The projection heard something.
  assert.deepEqual(touched, ['wT:t1']);
  // The ledger request carries the routing decision, target id included.
  const req = getRequest(requestId!)!;
  assert.equal(req.routing?.command, 'forward_to_session');
  assert.equal(req.routing?.targetSessionId, 'wT:t1');
});

test('forwardNote names the relay and the escape, with the confidence', () => {
  const note = forwardNote(forwardDecision({ confidence: 0.74 }));
  assert.match(note, /0\.74 confidence/);
  assert.match(note, /Workspace assistant/);
  assert.match(note, /not meant for you/);
});
