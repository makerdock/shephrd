import { test } from 'node:test';
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import type { AttentionItem, ServerEvent } from '@shephrd/shared';

/**
 * A snooze follows the thing, not the card id (the bug: "the snooze on the card does not work, it's popping back up").
 * Through the real ledger, `Attention` feed and SQLite: a snoozed decision the agent updates in place, re-asks under a
 * new card (`supersedes`), or that is re-raised by a Session stays hidden through rebuilds, a restart, a Session report
 * and the Workspace agent's own nudges. Something materially new (other choices, another question) brings it back once,
 * marked `woke`.
 */

const realInterval = globalThis.setInterval;
globalThis.setInterval = ((fn: () => void, ms: number) => realInterval(fn, ms).unref()) as typeof setInterval;

const { Attention } = await import('./attention.ts');
const { recordDecision } = await import('./chat-ask.ts');
const { markActed } = await import('./phase.ts');
const { splitSnoozed, saveSnooze, getSnooze, snoozesFor } = await import('./snooze.ts');

function harness() {
  const ws = { id: 'wR', name: 'Re-raise', root: null, orchestrators: [{ id: 'wR:t1', name: 'Share links', level: 'project', leadPaneId: 'wR:p1', agents: [], spawned: [] }] as unknown[] };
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
  let last: InstanceType<typeof Attention> | null = null;
  const make = () => (last = new Attention(fleet as never, agents as never, {} as never, (_ev: ServerEvent) => {}));
  const settle = () => last!.flush();
  return { fleet, make, settle };
}

const hour = () => Date.now() + 3_600_000;
const shown = (a: InstanceType<typeof Attention>, id: string) => a.list('wR').find((i: AttentionItem) => i.id === id);
const hidden = (a: InstanceType<typeof Attention>, id: string) => a.listSnoozed('wR').find((i: AttentionItem) => i.id === id);

test('an agent updating a snoozed decision in place, a rebuild and a restart keep it snoozed; new choices wake it once, marked woke', async () => {
  const h = harness();
  let attention = h.make();
  const out = await recordDecision(h.fleet as never, 'wR', { question: 'Which cache for sessions?', choices: ['LRU', 'SQLite'] }, 'wR:p1');
  await h.settle();
  assert.ok(shown(attention, out.card));
  attention.snooze(out.card, hour());
  assert.equal(shown(attention, out.card), undefined);

  // (a) The same card, updated in place with a reworded question: still hidden.
  const again = await recordDecision(h.fleet as never, 'wR', { question: 'Which cache should sessions use?', context: 'More context.', choices: ['LRU', 'SQLite'], updates: out.card }, 'wR:p1');
  assert.equal(again.requestId, out.requestId);
  attention.soon();
  await h.settle();
  assert.equal(shown(attention, out.card), undefined, 'a reworded question is not new');
  assert.equal(hidden(attention, out.card)?.title, 'Which cache should sessions use?');

  // A Session report and the Workspace agent's nudges (recovery, liveness) do not wake it.
  attention.reported('wR:t1', 'progress');
  markActed('wR:t1', Date.now(), false);
  await h.settle();
  assert.equal(shown(attention, out.card), undefined);

  // (c) The client reconnects / the server restarts: still hidden.
  attention = h.make();
  await h.settle();
  assert.equal(shown(attention, out.card), undefined);
  assert.ok(hidden(attention, out.card));

  // Materially new: other choices. It comes back once, marked woke, and stays visible.
  await recordDecision(h.fleet as never, 'wR', { question: 'Which cache should sessions use?', choices: ['LRU', 'SQLite', 'Redis'], updates: out.card }, 'wR:p1');
  attention.soon();
  await h.settle();
  assert.equal(shown(attention, out.card)?.woke, true);
  attention.soon();
  await h.settle();
  assert.equal(shown(attention, out.card)?.woke, true, 'marked new until it goes');
  assert.equal(getSnooze(out.card), null);

  // You messaging the Session still wakes a snooze (checked in snooze-flow.test.ts).
});

test('a snoozed decision re-asked under a new card (supersedes) keeps the snooze', async () => {
  const h = harness();
  const attention = h.make();
  const first = await recordDecision(h.fleet as never, 'wR', { question: 'Ship the auth rewrite now?', choices: ['Ship', 'Wait'] }, 'wR:p1');
  await h.settle();
  const until = hour();
  attention.snooze(first.card, until);

  const second = await recordDecision(h.fleet as never, 'wR', { question: 'Is the auth rewrite ready to ship?', choices: ['Ship', 'Wait', 'Split'], supersedes: [first.card] }, 'wR:p1');
  assert.notEqual(second.card, first.card);
  attention.soon();
  await h.settle();
  assert.equal(shown(attention, second.card), undefined, 'the new card inherits the snooze');
  assert.equal(shown(attention, first.card), undefined);
  assert.equal(hidden(attention, second.card)?.snooze?.until, until);
  assert.equal(hidden(attention, first.card), undefined, 'the old card is gone from the snoozed list');
});

test('splitSnoozed: a card re-raised under a new id adopts the snooze; another question or a new PR state is new', () => {
  const base: AttentionItem = { id: 'prompt:1', workspaceId: 'wS', kind: 'blocked', title: 'Share links: needs STRIPE_KEY', summary: '', at: 1, orchestratorId: 'wS:t1', paneId: 'p', requestId: null, pr: null, options: [], actions: ['open'] };
  saveSnooze(base, hour());
  // A retry raises the same card under a new id: it takes the snooze.
  const retry = { ...base, id: 'prompt:2' };
  let out = splitSnoozed([retry], snoozesFor('wS'), 'wS');
  assert.deepEqual([out.visible.length, out.snoozed.map((i) => i.id)], [0, ['prompt:2']]);
  assert.equal(getSnooze('prompt:1'), null);
  assert.ok(getSnooze('prompt:2'));
  // Next rebuild, same card: still snoozed.
  out = splitSnoozed([retry], snoozesFor('wS'), 'wS');
  assert.equal(out.snoozed.length, 1);
  // Another question on the same Session is something new.
  const other = { ...retry, title: 'Share links: needs OPENAI_KEY' };
  out = splitSnoozed([other], snoozesFor('wS'), 'wS');
  assert.deepEqual(out.visible.map((i) => [i.id, i.woke]), [['prompt:2', true]]);
  // Marked once: the next rebuild keeps showing it, still marked.
  out = splitSnoozed([other], snoozesFor('wS'), 'wS');
  assert.equal(out.visible[0]!.woke, true);
  // Gone, then it is not marked any more.
  splitSnoozed([], snoozesFor('wS'), 'wS');
  out = splitSnoozed([other], snoozesFor('wS'), 'wS');
  assert.equal(out.visible[0]!.woke, undefined);
});
