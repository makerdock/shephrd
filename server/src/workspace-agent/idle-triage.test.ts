import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { EventEmitter } from 'node:events';
import { test } from 'node:test';
import type { Orchestrator } from '@shephrd/shared';
import type { Fleet } from '../fleet.ts';
import {
  BACKSTOP_SILENT_MS,
  UNTRIAGED_MS,
  backstopMessage,
  decideSilence,
  listTriageDecisions,
  parseSilence,
  recordTriage,
  reconcileCoverage,
  silenceState,
  wireIdleTriage,
  type IdleTriageDeps,
} from './idle-triage.ts';

const RUN_WS = `wT-${randomUUID().slice(0, 8)}`;
let seq = 0;
/** A project-level Orchestrator enough for triage; unique ids per test by the sequence. */
function orch(over: Partial<Orchestrator> & { id?: string } = {}): Orchestrator {
  const id = over.id ?? `wT:t${++seq}`;
  return {
    id,
    workspaceId: RUN_WS,
    name: `Session ${id}`,
    leadPaneId: `${id.replace('t', 'p')}`,
    status: 'idle',
    level: 'project',
    agents: [],
    spawned: [],
    session: { herdrWorkspaceId: RUN_WS, branch: 'feat/thing', path: '/x', requestId: 'req_1', kind: 'feature', outcome: 'pr' },
    ...over,
  } as unknown as Orchestrator;
}

/** A fake fleet: an emitter with the snapshot list and a lastMessage. */
function fakeFleet(orchs: Orchestrator[] = [], replies: Record<string, string> = {}) {
  const em = new EventEmitter();
  const fleet = Object.assign(em, {
    orchestrators: () => orchs,
    lastMessage: async (paneId: string) => replies[paneId] ?? null,
  });
  return { fleet: fleet as unknown as Fleet, em };
}

interface Captured {
  cards: { o: Orchestrator; question: string; context: string }[];
  reports: { o: Orchestrator; fact: string }[];
  digests: { o: Orchestrator; text: string }[];
}

function deps(captured: Captured, over: Partial<IdleTriageDeps> = {}): IdleTriageDeps {
  return {
    lastMessage: async () => null,
    openPrs: async () => [],
    fileCard: (o, question, context) => {
      captured.cards.push({ o, question, context });
    },
    reportUp: (o, fact) => {
      captured.reports.push({ o, fact });
    },
    digestNote: (o, text) => {
      captured.digests.push({ o, text });
    },
    debounceMs: 20,
    env: { AI_GATEWAY_API_KEY: 'test-key' } as NodeJS.ProcessEnv,
    ...over,
  };
}

const capture = (): Captured => ({ cards: [], reports: [], digests: [] });

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

/** A gateway fetch that answers with the given choice at the given confidence. */
function gateway(choice: string, confidence: number) {
  return async () => ({
    status: 200,
    json: { answers: [{ type: 'choice', name: 'silence', choice, confidence, probabilities: [] }] },
  });
}

test('parseSilence reads the choice answer and rejects junk', () => {
  assert.deepEqual(parseSilence([{ type: 'choice', name: 'silence', choice: 'needs_you', confidence: 0.8 }]), { outcome: 'needs_you', confidence: 0.8 });
  assert.equal(parseSilence([]), null);
  assert.equal(parseSilence([{ type: 'choice', name: 'silence', choice: 'explode' }]), null);
  assert.equal(parseSilence('not an array'), null);
  assert.equal(parseSilence([{ type: 'choice', name: 'other', choice: 'digest' }]), null);
});

test('silenceState carries the last response and the session context', () => {
  const s = silenceState({ name: 'fix crash', status: 'idle', kind: 'bug', outcome: 'pr', branch: 'fix/x', openTodos: 2, lastResponse: 'Shall I merge?', openPrs: [] });
  assert.match(s, /fix crash/);
  assert.match(s, /Shall I merge\?/);
  assert.match(s, /Open todos: 2/);
  assert.match(silenceState({ name: 'x', status: 'idle', kind: null, outcome: 'pr', branch: null, openTodos: 0, lastResponse: null, openPrs: [] }), /nothing was read/);
});

test('decideSilence is null without a key, never throws on a failing gateway', async () => {
  const input = { name: 'x', status: 'idle', kind: null, outcome: 'pr', branch: null, openTodos: 0, lastResponse: null, openPrs: [] };
  assert.equal(await decideSilence(input, gateway('digest', 0.9), {} as NodeJS.ProcessEnv), null);
  const failing = async () => {
    throw new Error('network down');
  };
  assert.equal(await decideSilence(input, failing, { AI_GATEWAY_API_KEY: 'k' } as NodeJS.ProcessEnv), null);
  const bad = async () => ({ status: 500, json: {} });
  assert.equal(await decideSilence(input, bad, { AI_GATEWAY_API_KEY: 'k' } as NodeJS.ProcessEnv), null);
  const good = await decideSilence(input, gateway('report_up', 0.7), { AI_GATEWAY_API_KEY: 'k' } as NodeJS.ProcessEnv);
  assert.equal(good?.outcome, 'report_up');
  assert.equal(good?.model, 'subquadratic/subq-snap-1.3');
});

test('debounce: one idle event fires triage once after the window, digest outcome records only', async () => {
  const c = capture();
  const o = orch();
  const { fleet, em } = fakeFleet([o], { [o.leadPaneId]: 'Refactored the parser, all tests pass.' });
  const wiring = wireIdleTriage(fleet, deps(c, { fetchImpl: gateway('digest', 0.95) }));
  em.emit('agent-status', { orchestrator: o, agent: { paneId: o.leadPaneId }, from: 'working', to: 'idle' });
  assert.equal(wiring.pendingCount(), 1);
  assert.equal(c.digests.length, 0);
  await sleep(120);
  assert.equal(c.digests.length, 1);
  assert.match(c.digests[0]!.text, /nothing actionable/);
  assert.equal(c.cards.length, 0);
  assert.equal(c.reports.length, 0);
  const rows = listTriageDecisions(RUN_WS).filter((t) => t.sessionId === o.id);
  assert.equal(rows.length, 1);
  assert.equal(rows[0]!.outcome, 'digest');
  assert.equal(rows[0]!.source, 'decision-model');
  assert.equal(rows[0]!.model, 'subquadratic/subq-snap-1.3');
  wiring.dispose();
});

test('working again inside the window cancels the triage', async () => {
  const c = capture();
  const o = orch();
  const { fleet, em } = fakeFleet([o]);
  const wiring = wireIdleTriage(fleet, deps(c, { fetchImpl: gateway('report_up', 0.95) }));
  em.emit('agent-status', { orchestrator: o, agent: { paneId: o.leadPaneId }, from: 'working', to: 'idle' });
  assert.equal(wiring.pendingCount(), 1);
  em.emit('agent-status', { orchestrator: o, agent: { paneId: o.leadPaneId }, from: 'idle', to: 'working' });
  assert.equal(wiring.pendingCount(), 0);
  await sleep(120);
  assert.equal(c.reports.length + c.cards.length + c.digests.length, 0);
  wiring.dispose();
});

test('needs_you files a card with the session question', async () => {
  const c = capture();
  const o = orch();
  const { fleet, em } = fakeFleet([o], { [o.leadPaneId]: 'The migration is ready. Should I run it against production?' });
  const wiring = wireIdleTriage(fleet, deps(c, { fetchImpl: gateway('needs_you', 0.9), lastMessage: async () => 'The migration is ready. Should I run it against production?' }));
  em.emit('agent-status', { orchestrator: o, agent: { paneId: o.leadPaneId }, from: 'working', to: 'idle' });
  await sleep(120);
  assert.equal(c.cards.length, 1);
  assert.match(c.cards[0]!.question, /production/);
  assert.equal(c.reports.length, 0);
  const rows = listTriageDecisions(RUN_WS).filter((t) => t.sessionId === o.id);
  assert.equal(rows[0]!.outcome, 'needs_you');
  wiring.dispose();
});

test('report_up delivers to the Workspace agent report flow', async () => {
  const c = capture();
  const o = orch();
  const { fleet, em } = fakeFleet([o], { [o.leadPaneId]: 'TypeError: cannot read properties of undefined — the build is broken and I cannot fix it.' });
  const wiring = wireIdleTriage(fleet, deps(c, { fetchImpl: gateway('report_up', 0.88) }));
  em.emit('agent-status', { orchestrator: o, agent: { paneId: o.leadPaneId }, from: 'working', to: 'blocked' });
  await sleep(120);
  assert.equal(c.reports.length, 1);
  assert.match(c.reports[0]!.fact, /read_session/);
  assert.equal(c.cards.length, 0);
  wiring.dispose();
});

test('unsure (low confidence) falls back to report_up', async () => {
  const c = capture();
  const o = orch();
  const { fleet, em } = fakeFleet([o], { [o.leadPaneId]: 'hmm' });
  const wiring = wireIdleTriage(fleet, deps(c, { fetchImpl: gateway('digest', 0.2) }));
  em.emit('agent-status', { orchestrator: o, agent: { paneId: o.leadPaneId }, from: 'working', to: 'idle' });
  await sleep(120);
  assert.equal(c.reports.length, 1);
  assert.equal(c.digests.length, 0);
  const rows = listTriageDecisions(RUN_WS).filter((t) => t.sessionId === o.id);
  assert.equal(rows[0]!.outcome, 'report_up');
  assert.equal(rows[0]!.source, 'fallback');
  wiring.dispose();
});

test('a failing decision call falls back to report_up', async () => {
  const c = capture();
  const o = orch();
  const { fleet, em } = fakeFleet([o], { [o.leadPaneId]: 'done' });
  const failing = async () => {
    throw new Error('down');
  };
  const wiring = wireIdleTriage(fleet, deps(c, { fetchImpl: failing }));
  em.emit('agent-status', { orchestrator: o, agent: { paneId: o.leadPaneId }, from: 'working', to: 'idle' });
  await sleep(120);
  assert.equal(c.reports.length, 1);
  assert.match(c.reports[0]!.fact, /unsure or unreachable/);
  const rows = listTriageDecisions(RUN_WS).filter((t) => t.sessionId === o.id);
  assert.equal(rows[0]!.source, 'fallback');
  wiring.dispose();
});

test('done-but-unmerged files the needs-you card deterministically, no model call spent', async () => {
  const c = capture();
  const o = orch();
  const { fleet, em } = fakeFleet([o], { [o.leadPaneId]: 'All done, PR is green.' });
  let modelCalls = 0;
  const counting = async () => {
    modelCalls++;
    return { status: 200, json: { answers: [{ type: 'choice', name: 'silence', choice: 'digest', confidence: 0.99 }] } };
  };
  const wiring = wireIdleTriage(
    fleet,
    deps(c, {
      fetchImpl: counting,
      openPrs: async () => [{ url: 'https://github.com/x/y/pull/24', number: 24, state: 'open' }],
    }),
  );
  em.emit('agent-status', { orchestrator: o, agent: { paneId: o.leadPaneId }, from: 'working', to: 'idle' });
  await sleep(120);
  assert.equal(c.cards.length, 1);
  assert.match(c.cards[0]!.question, /Merge #24/);
  assert.equal(modelCalls, 0);
  assert.equal(c.reports.length, 0);
  const rows = listTriageDecisions(RUN_WS).filter((t) => t.sessionId === o.id);
  assert.equal(rows[0]!.outcome, 'needs_you');
  assert.equal(rows[0]!.source, 'rule');
  wiring.dispose();
});

test('one triage per quiet episode: a second idle event without working in between is skipped', async () => {
  const c = capture();
  const o = orch();
  const { fleet, em } = fakeFleet([o], { [o.leadPaneId]: 'note' });
  const wiring = wireIdleTriage(fleet, deps(c, { fetchImpl: gateway('digest', 0.95) }));
  em.emit('agent-status', { orchestrator: o, agent: { paneId: o.leadPaneId }, from: 'working', to: 'idle' });
  await sleep(120);
  assert.equal(c.digests.length, 1);
  // Idle again (e.g. herdr re-sending state): no second triage, the episode never ended.
  em.emit('agent-status', { orchestrator: o, agent: { paneId: o.leadPaneId }, from: 'idle', to: 'idle' });
  await sleep(120);
  assert.equal(c.digests.length, 1);
  // Working ends the episode; the next quiet is triaged again.
  em.emit('agent-status', { orchestrator: o, agent: { paneId: o.leadPaneId }, from: 'idle', to: 'working' });
  em.emit('agent-status', { orchestrator: o, agent: { paneId: o.leadPaneId }, from: 'working', to: 'idle' });
  await sleep(120);
  assert.equal(c.digests.length, 2);
  wiring.dispose();
});

test('the hook intake: a Stop on the lead pane starts the debounce, a tool use cancels it', async () => {
  const c = capture();
  const o = orch();
  const { fleet } = fakeFleet([o], { [o.leadPaneId]: 'paused mid-work' });
  const wiring = wireIdleTriage(fleet, deps(c, { fetchImpl: gateway('digest', 0.95) }));
  wiring.observeHook(o.leadPaneId, 'Stop');
  assert.equal(wiring.pendingCount(), 1);
  wiring.observeHook(o.leadPaneId, 'PostToolUse');
  assert.equal(wiring.pendingCount(), 0);
  wiring.observeHook(o.leadPaneId, 'Notification');
  await sleep(120);
  assert.equal(c.digests.length, 1);
  // A hook for a pane that is no Session's lead does nothing.
  wiring.observeHook('pane-nowhere', 'Stop');
  assert.equal(wiring.pendingCount(), 0);
  wiring.dispose();
});

test('the backstop: a missing projection row, a silent working row and an untriaged quiet row are gaps', () => {
  const now = 1_000_000_000_000;
  const live = [
    { id: 'a', name: 'A', status: 'working' as const },
    { id: 'b', name: 'B', status: 'working' as const },
    { id: 'c', name: 'C', status: 'idle' as const },
    { id: 'd', name: 'D', status: 'working' as const },
  ];
  const rows = [
    // a: no row at all.
    { id: 'b', name: 'B', status: 'working' as const, lastEventAt: now - BACKSTOP_SILENT_MS - 1, closedAt: null },
    { id: 'c', name: 'C', status: 'idle' as const, lastEventAt: now - UNTRIAGED_MS - 1, closedAt: null },
    { id: 'd', name: 'D', status: 'working' as const, lastEventAt: now - 60_000, closedAt: null },
  ];
  const c = reconcileCoverage(RUN_WS, live, rows, now, () => null);
  assert.equal(c.gaps.length, 3);
  assert.match(c.gaps.find((g) => g.id === 'a')!.problem, /no live row/);
  assert.match(c.gaps.find((g) => g.id === 'b')!.problem, /event stream/);
  assert.match(c.gaps.find((g) => g.id === 'c')!.problem, /idle triage missed it/);
  const msg = backstopMessage(c)!;
  assert.match(msg, /reconciliation/);
  assert.match(msg, /"A"/);
});

test('the backstop is silent when coverage is complete', () => {
  const now = 1_000_000_000_000;
  const live = [{ id: 'd', name: 'D', status: 'working' as const }];
  const rows = [{ id: 'd', name: 'D', status: 'working' as const, lastEventAt: now - 60_000, closedAt: null }];
  const c = reconcileCoverage(RUN_WS, live, rows, now, () => null);
  assert.equal(c.gaps.length, 0);
  assert.equal(backstopMessage(c), null);
  assert.equal(c.summary, 'coverage ok');
});

test('the backstop accepts a triage decision newer than the quiet event', () => {
  const now = 1_000_000_000_000;
  const quietSince = now - UNTRIAGED_MS - 1;
  const live = [{ id: 'c', name: 'C', status: 'idle' as const }];
  const rows = [{ id: 'c', name: 'C', status: 'idle' as const, lastEventAt: quietSince, closedAt: null }];
  const triaged = { at: quietSince + 1000 } as never;
  const c = reconcileCoverage(RUN_WS, live, rows, now, () => triaged);
  assert.equal(c.gaps.length, 0);
});

test('recordTriage persists outcome, model, confidence and latency (the calibration dataset)', () => {
  const t = recordTriage({
    sessionId: `${RUN_WS}:t-cal`,
    workspaceId: RUN_WS,
    outcome: 'report_up',
    confidence: 0.42,
    model: 'subquadratic/subq-snap-1.3',
    latencyMs: 210,
    source: 'fallback',
    reason: 'test row',
    at: 123,
  });
  const rows = listTriageDecisions(RUN_WS).filter((r) => r.sessionId === `${RUN_WS}:t-cal`);
  assert.equal(rows.length, 1);
  assert.equal(rows[0]!.id, t.id);
  assert.equal(rows[0]!.confidence, 0.42);
  assert.equal(rows[0]!.latencyMs, 210);
  assert.equal(rows[0]!.source, 'fallback');
});
