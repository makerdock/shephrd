import { test } from 'node:test';
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import type { AttentionItem, Orchestrator, RequestRecord, ServerEvent } from '@shephrd/shared';

/**
 * "Needs you" stays current (card-targets.ts, attention.ts): no card names a tab or pane that is gone, a card follows a
 * reopened Session, a closed one's card opens its transcript, delivered work whose Session closed as done leaves, and
 * the list is re-evaluated when you message a Session, when its agent writes, and when a tab closes or reopens.
 * Regression for live cards like `outcome:req_763e0f9c` (plan, Session w13P:t2Y closed → its pane w13P:p32 was a 404 on
 * `/agents/:paneId/content` and `/sessions/:id/chat`) and `outcome:req_b81d7acb` (ops delivered, Session auto-closed,
 * card still up hours later).
 */

const realInterval = globalThis.setInterval;
globalThis.setInterval = ((fn: () => void, ms: number) => realInterval(fn, ms).unref()) as typeof setInterval;

const { resolveTarget, retarget } = await import('./card-targets.ts');
const { Attention } = await import('./attention.ts');
const { getRequest, newRequest, saveRequest } = await import('./ledger.ts');
const { applyDelivery, readDelivery } = await import('./outcomes.ts');
const { recordClosed, closedTab } = await import('./archive.ts');
const { markActed } = await import('./phase.ts');
const { matchReply, decisionRecord } = await import('./chat-cards.ts');
const { db } = await import('../store/db.ts');

function tab(id: string, lead: string, extra: Partial<Orchestrator> = {}): Orchestrator {
  return {
    id,
    workspaceId: id.split(':')[0]!,
    level: 'project',
    name: `Session ${id}`,
    leadPaneId: lead,
    agents: [{ paneId: lead, status: 'idle', lastActivityAt: 0 }],
    spawned: [],
    needsYou: false,
    status: 'idle',
    session: null,
    plan: null,
    pendingPrompt: null,
    lastActivityAt: 0,
    ...extra,
  } as unknown as Orchestrator;
}

function card(extra: Partial<AttentionItem>): AttentionItem {
  return { id: 'c1', workspaceId: 'nyT', kind: 'done', title: 't', summary: 's', at: 1, orchestratorId: null, paneId: null, requestId: null, pr: null, options: [], actions: ['open', 'dismiss'], ...extra };
}

function close(tabId: string, workspaceId: string, requestId: string | null = null): string {
  return recordClosed({ workspaceId, name: `Session ${tabId}`, orchestratorId: tabId, agentKind: 'claude', agentSessionId: null, cwd: '/tmp', branch: null, isWorktree: false, worktreeKept: false, kept: [], requestId, kind: null, prs: [], reason: 'test', auto: true });
}

function reopenAs(closedId: string, tabId: string) {
  db.prepare(`UPDATE closed_sessions SET reopened_at = ?, reopened_as = ? WHERE id = ?`).run(Date.now(), tabId, closedId);
}

const src = (orchestrators: Orchestrator[], requests: RequestRecord[] = []) => ({ orchestrators, closedTab, request: (id: string) => requests.find((r) => r.id === id) ?? null });

// ---- Pure: where a card points -----------------------------------------------------------------------------------

test('a live tab keeps its card; a pane that is no longer the tab\'s falls back to its Lead', () => {
  const o = tab('nyT:t1', 'nyT:p1', { spawned: [{ paneId: 'nyT:p1w', status: 'blocked' }] as never });
  assert.deepEqual(resolveTarget(card({ orchestratorId: 'nyT:t1', paneId: 'nyT:p1w' }), src([o])), { orchestratorId: 'nyT:t1', paneId: 'nyT:p1w', closedId: null });
  assert.deepEqual(resolveTarget(card({ orchestratorId: 'nyT:t1', paneId: 'nyT:p_gone' }), src([o])), { orchestratorId: 'nyT:t1', paneId: 'nyT:p1', closedId: null });
});

test('a closed tab: no pane, Open goes to its transcript (closedId); with nowhere to go, Open is dropped', () => {
  const cs = close('nyT:t2', 'nyT');
  const out = retarget(card({ orchestratorId: 'nyT:t2', paneId: 'nyT:p2' }), src([]));
  assert.equal(out.orchestratorId, null);
  assert.equal(out.paneId, null, 'never the dead pane');
  assert.equal(out.closedId, cs);
  assert.ok(out.actions.includes('open'));
  const nowhere = retarget(card({ orchestratorId: 'nyT:never-closed', paneId: 'nyT:p9' }), src([]));
  assert.equal(nowhere.paneId, null);
  assert.ok(!nowhere.actions.includes('open'), 'no dead Open button');
});

test('a reopened Session: the card follows the chain of reopens to the live tab and its Lead', () => {
  const a = close('nyT:t20', 'nyT');
  reopenAs(a, 'nyT:t21');
  const b = close('nyT:t21', 'nyT');
  reopenAs(b, 'nyT:t32');
  const live = tab('nyT:t32', 'nyT:p32');
  assert.deepEqual(resolveTarget(card({ orchestratorId: 'nyT:t20', paneId: 'nyT:p20' }), src([live])), { orchestratorId: 'nyT:t32', paneId: 'nyT:p32', closedId: null });
});

test('a card with only a request finds its newest live Session', () => {
  const r = newRequest('nyT', 'x', null);
  r.sessions.push({ orchestratorId: 'nyT:t40', paneId: 'nyT:p40', label: 'old' }, { orchestratorId: 'nyT:t41', paneId: 'nyT:p41', label: 'new' });
  const t = resolveTarget(card({ requestId: r.id }), src([tab('nyT:t41', 'nyT:p41')], [r]));
  assert.equal(t.orchestratorId, 'nyT:t41');
});

test('a Workspace agent card (no tab, no request) is left alone', () => {
  const c = card({ kind: 'approval', actions: ['answer'] });
  assert.equal(retarget(c, src([])), c);
});

// ---- Decisions answered in your own words ------------------------------------------------------------------------

test('a reply typed into a Session\'s own chat answers the decision it asked; the Workspace agent\'s chat does not', () => {
  const r = decisionRecord(newRequest('nyT', 'Which cache?', null), { question: 'Which cache?', choices: [{ key: 'a', label: 'Redis' }, { key: 'b', label: 'LRU' }], context: null } as never, [], { paneId: 'nyT:p50', at: 1, messageId: null, orchestratorId: 'nyT:t50' });
  assert.equal(matchReply('use sqlite instead, simpler', [r], 'nyT:p50'), null, 'without ownWords, free text answers nothing');
  assert.deepEqual(matchReply('use sqlite instead, simpler', [r], 'nyT:p50', true), { requestId: r.id, chosen: 'reply' });
  assert.deepEqual(matchReply('redis', [r], 'nyT:p50', true), { requestId: r.id, chosen: 'a' }, 'a typed choice is still that choice');
  assert.equal(matchReply('sure', [r], 'nyT:p_other', true), null, 'another Session\'s chat');
  const wa = decisionRecord(newRequest('nyT', 'Ship it?', null), { question: 'Ship it?', choices: [{ key: 'y', label: 'Yes' }], context: null } as never, [], { paneId: 'agent:nyT', at: 1, messageId: null });
  assert.equal(matchReply('what about the tests', [wa], 'agent:nyT', true), null);
});

// ---- Through the real feed ---------------------------------------------------------------------------------------

function harness(wsId: string, orchestrators: Orchestrator[]) {
  const ws = { id: wsId, name: wsId, root: null, orchestrators };
  const fleet = Object.assign(new EventEmitter(), {
    state: { workspaces: [ws] },
    orchestrators: () => ws.orchestrators,
    orchestratorOf: (pane: string) => ws.orchestrators.find((o) => o.leadPaneId === pane),
    content: async () => null,
    channel: () => null,
    lastMessage: async () => null,
    publishStateSoon: () => {},
    refreshNow: () => {},
  });
  const agents = { state: () => ({ approval: null, lastActivityAt: 0 }), get: () => ({ report: () => {} }) };
  const events: ServerEvent[] = [];
  const attention = new Attention(fleet as never, agents as never, {} as never, (ev) => events.push(ev));
  const settle = () => new Promise((r) => setTimeout(r, 1300));
  const lastPush = () => (events.filter((e) => e.type === 'attention').at(-1) as Extract<ServerEvent, { type: 'attention' }> | undefined)?.items ?? null;
  return { ws, fleet, attention, events, settle, lastPush };
}

function askCard(o: Orchestrator) {
  const item: AttentionItem = card({ id: `done:${o.id}`, workspaceId: o.workspaceId, title: `${o.name} is asking you`, summary: 'Which one?', orchestratorId: o.id, paneId: o.leadPaneId });
  db.prepare(`INSERT OR REPLACE INTO attention_done (id, workspace_id, json, at) VALUES (?, ?, ?, ?)`).run(item.id, item.workspaceId, JSON.stringify(item), Date.now());
  return item.id;
}

test('a tab closing re-points its card at once (SSE attention), before the next rebuild', async () => {
  const o = tab('nyA:t1', 'nyA:p1');
  const r = newRequest('nyA', 'Plan streamer reactions', null);
  r.outcome = 'plan';
  r.sessions.push({ orchestratorId: o.id, paneId: o.leadPaneId, label: 'Plan' });
  applyDelivery(r, readDelivery({ summary: 'Three steps', artifactId: 'art-0123456789ab' }, 'plan', o.id));
  saveRequest(r);
  const h = harness('nyA', [o]);
  await h.settle();
  const before = h.attention.list('nyA').find((i) => i.id === `outcome:${r.id}`)!;
  assert.equal(before.paneId, 'nyA:p1');

  // The Session closes (not approved: a plan isn't done until you approve it, so the card stays).
  const cs = close(o.id, 'nyA', r.id);
  h.ws.orchestrators = [];
  h.fleet.emit('event', { type: 'state', state: h.fleet.state });
  const pushed = h.lastPush()!.find((i) => i.id === `outcome:${r.id}`)!;
  assert.equal(pushed.paneId, null, 'pushed straight away, without the dead pane');
  assert.equal(pushed.closedId, cs);
  assert.ok(pushed.actions.includes('open'), 'Open goes to the transcript');
  assert.equal(h.attention.list('nyA').find((i) => i.id === `outcome:${r.id}`)!.orchestratorId, null);

  // Reopened under a new tab: the card follows it.
  reopenAs(cs, 'nyA:t9');
  h.ws.orchestrators = [tab('nyA:t9', 'nyA:p9')];
  h.fleet.emit('event', { type: 'state', state: h.fleet.state });
  const followed = h.lastPush()!.find((i) => i.id === `outcome:${r.id}`)!;
  assert.deepEqual([followed.orchestratorId, followed.paneId, followed.closedId], ['nyA:t9', 'nyA:p9', null]);
});

test('a delivered ops / answer whose Session closed as done leaves "Needs you"', async () => {
  const ops = newRequest('nyB', 'Redeploy server', null);
  ops.outcome = 'ops';
  ops.sessions.push({ orchestratorId: 'nyB:t2X', paneId: 'nyB:p31', label: 'Redeploy server, Mac app + iPhone' });
  applyDelivery(ops, readDelivery({ summary: 'All three run a76b6bd', details: 'checked live' }, 'ops', 'nyB:t2X'));
  saveRequest(ops);
  const needsStep = newRequest('nyB', 'Log in to asc', null);
  needsStep.outcome = 'ops';
  needsStep.sessions.push({ orchestratorId: 'nyB:t3', paneId: 'nyB:p3', label: 'asc' });
  applyDelivery(needsStep, readDelivery({ summary: 'Your turn', command: 'asc auth login' }, 'ops', 'nyB:t3'));
  saveRequest(needsStep);
  // Working, so the feed doesn't try to auto-close them through herdr.
  const h = harness('nyB', [tab('nyB:t2X', 'nyB:p31', { status: 'working' } as never), tab('nyB:t3', 'nyB:p3', { status: 'working' } as never)]);
  await h.settle();
  assert.ok(h.attention.list('nyB').some((i) => i.id === `outcome:${ops.id}`), 'up while its Session is open');

  close('nyB:t2X', 'nyB', ops.id);
  close('nyB:t3', 'nyB', needsStep.id);
  h.ws.orchestrators = [];
  h.attention.soon();
  await h.settle();
  const ids = h.attention.list('nyB').map((i) => i.id);
  assert.ok(!ids.includes(`outcome:${ops.id}`), 'delivered and closed as done: gone');
  assert.ok(ids.includes(`outcome:${needsStep.id}`), 'an ops step that is still yours stays, opening the transcript');
  assert.equal(getRequest(ops.id)!.decision, null, 'nothing is decided for you');
});

test('messaging a Session re-evaluates its cards at once (handed off: its question card goes)', async () => {
  const o = tab('nyC:t1', 'nyC:p1');
  const h = harness('nyC', [o]);
  const id = askCard(o);
  h.attention.soon();
  await h.settle();
  assert.ok(h.attention.list('nyC').some((i) => i.id === id));
  // No fleet event: only the message you sent.
  markActed(o.id);
  await h.settle();
  assert.ok(!h.attention.list('nyC').some((i) => i.id === id), 'gone within seconds of the message');
  assert.ok(!h.lastPush()!.some((i) => i.id === id), 'and pushed over SSE');
});

test('a card\'s agent writing to its transcript re-evaluates the list', async () => {
  const o = tab('nyD:t1', 'nyD:p1');
  const h = harness('nyD', [o]);
  const id = askCard(o);
  h.attention.soon();
  await h.settle();
  assert.ok(h.attention.list('nyD').some((i) => i.id === id));
  // Its question was answered in the terminal (the stored card is cleared as onStatus does), then the agent wrote.
  db.prepare(`DELETE FROM attention_done WHERE id = ?`).run(id);
  h.fleet.emit('event', { type: 'messages', paneIds: ['nyD:p1'], sessionId: 's', messages: [] });
  await h.settle();
  assert.ok(!h.attention.list('nyD').some((i) => i.id === id));
  // A pane with no card doesn't trigger anything (no rebuild per keystroke of every agent).
});

test('a question card whose Session closed is dropped and its row deleted', async () => {
  const o = tab('nyF:t1', 'nyF:p1');
  const h = harness('nyF', [o]);
  const id = askCard(o);
  h.attention.soon();
  await h.settle();
  close(o.id, 'nyF');
  h.ws.orchestrators = [];
  h.attention.soon();
  await h.settle();
  assert.ok(!h.attention.list('nyF').some((i) => i.id === id));
  assert.equal(db.prepare(`SELECT 1 FROM attention_done WHERE id = ?`).get(id), undefined);
});
