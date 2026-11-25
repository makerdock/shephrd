import { test } from 'node:test';
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import type { AttentionItem, ChatRef, ServerEvent } from '@shephrd/shared';

/**
 * Needs-you cards checked against the open ones before they are raised (card-dedupe.ts): the pure rules, then the
 * whole flow through the real ledger, `Attention` feed and Cleared history (SQLite in a temp SHEPHRD_DATA_DIR):
 * update in place, supersede (#152 + #153 → #152–#154), unrelated, a Session's card vs the Workspace agent's about
 * the same PR, explicit `updates` / `supersedes`, and a card the user already answered.
 */

const realInterval = globalThis.setInterval;
globalThis.setInterval = ((fn: () => void, ms: number) => realInterval(fn, ms).unref()) as typeof setInterval;

const dd = await import('./card-dedupe.ts');
const { Attention } = await import('./attention.ts');
const { getRequest } = await import('./ledger.ts');
const { recordDecision, replyToDecision, openCardSummaries } = await import('./chat-ask.ts');
const { clearedFor } = await import('./cleared.ts');

type Facts = import('./card-dedupe.ts').CardFacts;
const f = (card: string, text: string, extra: Partial<Facts> = {}): Facts => ({
  card,
  kind: 'decision',
  title: text,
  requestId: card ? card.replace(/^ask:/, '') : null,
  text,
  prs: [],
  sessions: [],
  branches: [],
  asker: 'agent:w',
  at: 1,
  ...extra,
});
const pr = (n: number): ChatRef => ({ kind: 'pr', label: `#${n}`, url: `https://github.com/o/r/pull/${n}` });

// ---- The rules -------------------------------------------------------------------------------

test('similarity: word overlap without PR numbers or stop words', () => {
  assert.equal(dd.similarity('Merge #152?', 'Merge #153?'), 1, 'PR numbers are compared as PRs, not words');
  assert.equal(dd.similarity('Which cache for sessions?', 'Merge #24?'), 0);
  assert.ok(dd.similarity('Approve the share links plan?', 'Approve the share-links plan now?') >= 0.8);
  assert.equal(dd.prKey('https://github.com/O/R/pull/12'), 'o/r#12');
});

test('planCard: same question in the same chat updates; another chat supersedes', () => {
  const old = f('ask:req_a', 'Merge #24?', { prs: ['o/r#24'] });
  const same = dd.planCard(f('', 'Merge #24 now?', { prs: ['o/r#24'] }), [old]);
  assert.equal(same.update?.card, 'ask:req_a');
  assert.deepEqual(same.supersede, []);
  const fromSession = { ...old, asker: 'wDdS:p1', sessions: ['wDdS:t1'] };
  const other = dd.planCard(f('', 'Merge #24?', { prs: ['o/r#24'] }), [fromSession]);
  assert.equal(other.update, null, "a card asked in another chat isn't updated: its pick would go to the wrong agent");
  assert.deepEqual(other.supersede.map((s) => s.card.card), ['ask:req_a']);
});

test('planCard: a card whose PRs cover the old ones supersedes them; partial overlap is only related', () => {
  const a = f('ask:req_1', 'Merge #152?', { prs: ['o/r#152'], at: 1 });
  const b = f('ask:req_2', 'Merge #153?', { prs: ['o/r#153'], at: 2 });
  const both = dd.planCard(f('', 'Merge #152 and #153?', { prs: ['o/r#152', 'o/r#153'] }), [a, b]);
  assert.deepEqual(both.supersede.map((s) => s.card.card).sort(), ['ask:req_1', 'ask:req_2']);
  assert.equal(both.update, null);
  const partial = dd.planCard(f('', 'Merge #153 and #154?', { prs: ['o/r#153', 'o/r#154'] }), [f('ask:req_3', 'Merge #152 and #153?', { prs: ['o/r#152', 'o/r#153'] })]);
  assert.deepEqual(partial.supersede, []);
  assert.deepEqual(partial.related.map((r) => r.why), [['same PR #153', 'similar question']]);
});

test('planCard: unrelated cards stay; different PRs are different work whatever the words', () => {
  const open = [f('ask:req_1', 'Merge #24?', { prs: ['o/r#24'] }), f('ask:req_2', 'Which cache for sessions?')];
  const p = dd.planCard(f('', 'Merge #40?', { prs: ['o/r#40'] }), open);
  assert.equal(p.update, null);
  assert.deepEqual(p.supersede, []);
  assert.deepEqual(p.related, []);
});

test('planCard: live prompts, PR cards and answers are never replaced; plan/ops only when named', () => {
  const prompt = f('blocked:p1', 'Merge #24?', { kind: 'blocked', prs: ['o/r#24'] });
  const prCard = f('pr:https://github.com/o/r/pull/24', 'Review share links', { kind: 'pr', prs: ['o/r#24'] });
  const plan = f('outcome:req_p', 'Plan: share links', { kind: 'plan', sessions: ['wDdS:t1'] });
  const p = dd.planCard(f('', 'Merge #24 and #25?', { prs: ['o/r#24', 'o/r#25'], sessions: ['wDdS:t1'] }), [prompt, prCard, plan], { supersedes: ['blocked:p1', 'outcome:req_p'] });
  assert.deepEqual(p.supersede.map((s) => s.card.card), ['outcome:req_p']);
  assert.ok(p.notes.some((n) => n.startsWith('blocked:p1')));
  assert.deepEqual(p.related.map((r) => r.card.card).sort(), ['blocked:p1', 'pr:https://github.com/o/r/pull/24'].sort());
});

test('planCard: a decision already answered is never touched, and is reported as answered', () => {
  const answered = f('ask:req_1', 'Merge #152?', { prs: ['o/r#152'], chosen: 'Merge' });
  const p = dd.planCard(f('', 'Merge #152 and #153?', { prs: ['o/r#152', 'o/r#153'] }), [answered], { updates: 'ask:req_1' });
  assert.equal(p.update, null);
  assert.deepEqual(p.supersede, []);
  assert.deepEqual(p.answered.map((a) => a.card), ['ask:req_1']);
  assert.match(dd.dedupeResult(p, 'ask:req_2').result, /^created card ask:req_2; already answered: ask:req_1 \(Merge\)/);
});

// ---- The flow --------------------------------------------------------------------------------

function harness(wsId: string) {
  const ws = {
    id: wsId,
    name: 'Dedupe',
    root: null,
    orchestrators: [{ id: `${wsId}:t1`, name: 'Share links', level: 'project', leadPaneId: `${wsId}:p1`, agents: [], spawned: [], session: { branch: 'feat/share-links', requestId: null } }] as unknown[],
  };
  const fleet = Object.assign(new EventEmitter(), {
    state: { workspaces: [ws] },
    orchestrators: () => [],
    content: async () => null,
    channel: () => null,
    lastMessage: async () => null,
    publishStateSoon: () => {},
    refreshNow: () => {},
  });
  const agents = { state: () => ({ approval: null, lastActivityAt: 0 }), get: () => ({ report: () => {} }) };
  const events: ServerEvent[] = [];
  const attention = new Attention(fleet as never, agents as never, {} as never, (ev) => events.push(ev));
  attention.chatMessages = async () => [];
  const ids = () => attention.list(wsId).map((i: AttentionItem) => i.id).sort();
  /** Wait for the feed's rebuild (debounced, slower under a full test run) to show exactly `want`. */
  const shows = async (want: string[], ms = 15_000) => {
    const end = Date.now() + ms;
    while (Date.now() < end && JSON.stringify(ids()) !== JSON.stringify([...want].sort())) await new Promise((r) => setTimeout(r, 100));
    assert.deepEqual(ids(), [...want].sort());
  };
  return { fleet: fleet as never, attention, shows, ids, wsId };
}

test('flow: update in place — the same question again changes the open card, no second one', async () => {
  const h = harness('wDdU');
  const one = await recordDecision(h.fleet, h.wsId, { question: 'Merge #24?', refs: [pr(24)], choices: ['Merge', 'Not now'] }, 'agent:wDdU');
  assert.equal(one.outcome, 'created');
  await h.shows([one.card]);
  const two = await recordDecision(h.fleet, h.wsId, { question: 'Merge #24 now that checks pass?', context: 'All green.', refs: [pr(24)], choices: ['Merge', 'Wait'] }, 'agent:wDdU');
  assert.equal(two.outcome, 'updated');
  assert.equal(two.updated, true);
  assert.equal(two.requestId, one.requestId);
  assert.equal(two.result, `updated card ${one.card}`);
  await h.shows([one.card]);
  const end = Date.now() + 15_000;
  while (Date.now() < end && h.attention.list(h.wsId)[0]?.title !== 'Merge #24 now that checks pass?') await new Promise((r) => setTimeout(r, 100));
  const card = h.attention.list(h.wsId)[0]!;
  assert.equal(card.title, 'Merge #24 now that checks pass?');
  assert.deepEqual(card.options.map((o) => o.label), ['Merge', 'Wait']);
});

test('flow: supersede — a combined merge card covers #152 and #153, which go to Cleared as "superseded by"', async () => {
  const h = harness('wDdS');
  const a = await recordDecision(h.fleet, h.wsId, { question: 'Merge #152?', refs: [pr(152)], choices: ['Merge', 'Not now'] }, 'agent:wDdS');
  const b = await recordDecision(h.fleet, h.wsId, { question: 'Merge #153?', refs: [pr(153)], choices: ['Merge', 'Not now'] }, 'agent:wDdS');
  assert.equal(b.outcome, 'created', 'a different PR is different work');
  await h.shows([a.card, b.card]);

  const all = await recordDecision(h.fleet, h.wsId, { question: 'Merge #152, #153 and #154?', refs: [pr(152), pr(153), pr(154)], choices: ['Merge all', 'Not now'] }, 'agent:wDdS');
  assert.equal(all.outcome, 'created');
  assert.deepEqual(all.superseded!.map((s) => s.card).sort(), [a.card, b.card].sort());
  assert.match(all.result!, /^created card ask:req_\S+; superseded /);
  assert.deepEqual(h.ids(), [], 'the old cards are off the list at once');
  for (const old of [a, b]) {
    const r = getRequest(old.requestId)!;
    assert.equal(r.status, 'cancelled');
    assert.equal(r.chat?.supersededBy, all.card);
    assert.equal(r.chat?.chosen, null);
  }
  const history = clearedFor(h.wsId);
  assert.deepEqual(history.map((c) => c.id).sort(), [a.card, b.card].sort());
  assert.ok(history.every((c) => c.reason === 'superseded' && c.supersededBy === all.card && c.label === 'Superseded by “Merge #152, #153 and #154?” · auto-dismissed'));
  await h.shows([all.card]);

  // A pick on an old card that was still on someone's screen is recorded, not dropped.
  assert.equal(replyToDecision(h.fleet, h.wsId, `Re: Merge #152? (approval ${a.card}) — Merge`, 'agent:wDdS'), a.requestId);
  assert.equal(getRequest(a.requestId)!.chat?.chosen, 'c1');
  assert.equal(getRequest(a.requestId)!.status, 'cancelled', 'still superseded; the pick is kept on it');
  assert.equal(getRequest(all.requestId)!.chat?.chosen, null, 'the new card is not answered by a pick on the old one');
});

test('flow: unrelated cards are created side by side', async () => {
  const h = harness('wDdN');
  const a = await recordDecision(h.fleet, h.wsId, { question: 'Merge #24?', refs: [pr(24)], choices: ['Merge', 'Not now'] }, 'agent:wDdN');
  const b = await recordDecision(h.fleet, h.wsId, { question: 'Which cache for sessions?', choices: ['SQLite', 'LRU'] }, 'agent:wDdN');
  assert.equal(b.outcome, 'created');
  assert.deepEqual([b.superseded, b.related, b.answered], [[], [], []]);
  assert.equal(b.result, `created card ${b.card}`);
  await h.shows([a.card, b.card]);
});

test("flow: a Session's own card and the Workspace agent's card about the same PR become one", async () => {
  const h = harness('wDdP');
  const s = await recordDecision(h.fleet, h.wsId, { question: 'Ready to merge #155?', refs: [pr(155)], choices: ['Merge', 'Not now'] }, 'wDdP:p1');
  await h.shows([s.card]);
  assert.equal(h.attention.list(h.wsId)[0]!.orchestratorId, 'wDdP:t1');
  const w = await recordDecision(h.fleet, h.wsId, { question: 'Merge #155 (share links)?', refs: [pr(155)], choices: ['Merge', 'Not now'] }, 'agent:wDdP');
  assert.equal(w.outcome, 'created', "the Session's card is not updated: its pick would go to the Session");
  assert.deepEqual(w.superseded!.map((x) => [x.card, x.why]), [[s.card, 'same question, asked in another chat']]);
  await h.shows([w.card]);
});

test('flow: the same Session asking a near-identical question updates its card', async () => {
  const h = harness('wDdB');
  const a = await recordDecision(h.fleet, h.wsId, { question: 'Which cache should sessions use?', choices: ['SQLite', 'LRU'] }, 'wDdB:p1', { requestId: 'req_session_b' });
  const b = await recordDecision(h.fleet, h.wsId, { question: 'Which cache should the sessions use, now that SQLite is in?', choices: ['SQLite', 'LRU'] }, 'wDdB:p1', { requestId: 'req_session_b' });
  assert.equal(b.outcome, 'updated');
  assert.equal(b.requestId, a.requestId);
});

test('flow: explicit updates / supersedes, and list_open_cards', async () => {
  const h = harness('wDdE');
  const a = await recordDecision(h.fleet, h.wsId, { question: 'Ship the iPhone build?', choices: ['Ship', 'Wait'] }, 'agent:wDdE');
  const b = await recordDecision(h.fleet, h.wsId, { question: 'Close the duplicate Session?', choices: ['Close', 'Keep'] }, 'agent:wDdE');
  await h.shows([a.card, b.card]);
  const listed = openCardSummaries(h.fleet, h.wsId);
  assert.deepEqual(listed.cards.map((c) => c.card).sort(), [a.card, b.card].sort());
  assert.ok(listed.cards.every((c) => c.replaceable && c.askedBy === 'workspace agent' && c.choices.length === 2));

  const up = await recordDecision(h.fleet, h.wsId, { question: 'Ship build 25 to TestFlight?', choices: ['Ship', 'Wait'], updates: a.card }, 'agent:wDdE');
  assert.equal(up.outcome, 'updated');
  assert.equal(up.requestId, a.requestId);
  const sup = await recordDecision(h.fleet, h.wsId, { question: 'Clean up the Sessions?', choices: ['Clean up', 'Keep'], supersedes: [b.card, 'ask:req_missing'] }, 'agent:wDdE');
  assert.deepEqual(sup.superseded!.map((x) => x.card), [b.card]);
  assert.deepEqual(sup.notes, ['ask:req_missing is not an open card; nothing to supersede.']);
});

test('flow: a card the user already answered keeps its pick; the new card says so', async () => {
  const h = harness('wDdA');
  const a = await recordDecision(h.fleet, h.wsId, { question: 'Merge #160?', refs: [pr(160)], choices: ['Merge', 'Not now'] }, 'agent:wDdA');
  assert.equal(replyToDecision(h.fleet, h.wsId, `Re: Merge #160? (approval ${a.card}) — Not now`, 'agent:wDdA'), a.requestId);
  const b = await recordDecision(h.fleet, h.wsId, { question: 'Merge #160 and #161?', refs: [pr(160), pr(161)], choices: ['Merge', 'Not now'], supersedes: [a.card] }, 'agent:wDdA');
  assert.equal(b.outcome, 'created');
  assert.deepEqual(b.superseded, []);
  assert.deepEqual(b.answered, [{ card: a.card, question: 'Merge #160?', chosen: 'Not now' }]);
  const r = getRequest(a.requestId)!;
  assert.equal(r.chat?.chosen, 'c2', 'the pick stands');
  assert.equal(r.status, 'done');
  assert.equal(r.chat?.supersededBy, undefined);
  assert.deepEqual(openCardSummaries(h.fleet, h.wsId).answered, [{ card: a.card, question: 'Merge #160?', chosen: 'Not now' }]);
});
