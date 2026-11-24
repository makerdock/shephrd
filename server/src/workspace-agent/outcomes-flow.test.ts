import { test } from 'node:test';
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import type { AttentionItem, ServerEvent } from '@shephrd/shared';

/**
 * A delivered outcome through the real `Attention` feed and ledger (SQLite in a temp SHEPHRD_DATA_DIR): delivery →
 * its "Needs you" card → the user's decision → the request done and the Workspace agent told. Only herdr, gh and the
 * Workspace agent are stood in; the Session's tab is gone, so nothing is typed into a pane.
 */

// The feed re-reads PR state every minute; don't let that keep the test process alive.
const realInterval = globalThis.setInterval;
globalThis.setInterval = ((fn: () => void, ms: number) => realInterval(fn, ms).unref()) as typeof setInterval;

const { Attention } = await import('./attention.ts');
const { getRequest, newRequest, saveRequest } = await import('./ledger.ts');
const { applyDelivery, readDelivery } = await import('./outcomes.ts');

function harness() {
  const ws = { id: 'wE', name: 'E2E', root: null, orchestrators: [] as unknown[] };
  const fleet = Object.assign(new EventEmitter(), {
    state: { workspaces: [ws] },
    orchestrators: () => [],
    content: async () => null,
    channel: () => null,
    lastMessage: async () => null,
    publishStateSoon: () => {},
    refreshNow: () => {},
  });
  const reports: string[] = [];
  const agents = { state: () => ({ approval: null, lastActivityAt: 0 }), get: () => ({ report: (t: string) => reports.push(t) }) };
  const events: ServerEvent[] = [];
  const attention = new Attention(fleet as never, agents as never, {} as never, (ev) => events.push(ev));
  const settle = () => new Promise((r) => setTimeout(r, 1300));
  return { attention, reports, events, settle };
}

test('an ops delivery shows a Needs-you card; Done records it, closes the card and tells the Workspace agent', async () => {
  const h = harness();
  const r = newRequest('wE', 'TestFlight link for 0.4.0', 'Upload build 57 and send the link');
  r.outcome = 'ops';
  r.sessions.push({ orchestratorId: 'wE:t9', paneId: 'wE:p9', label: 'TestFlight upload' });
  r.prs.push({ url: 'https://github.com/acme/app/pull/19', number: 19, title: 'fix: signing' });
  saveRequest(r);
  await h.settle();
  assert.equal(h.attention.list('wE').length, 0, 'nothing delivered, no card (a merged supporting PR is not a delivery)');

  applyDelivery(r, readDelivery({ summary: 'Build 57 is in TestFlight', link: 'https://testflight.apple.com/join/Qx7pL2aB', details: '0.4.0 (57)' }, 'ops', 'wE:t9'));
  saveRequest(r);
  h.attention.soon();
  await h.settle();
  const card = h.attention.list('wE').find((i: AttentionItem) => i.id === `outcome:${r.id}`);
  assert.ok(card, 'the delivery has a card');
  assert.equal(card.kind, 'ops');
  assert.equal(card.title, 'Done: TestFlight upload');
  assert.deepEqual(card.actions, ['done', 'retry', 'dismiss']);
  assert.equal(card.delivery?.link, 'https://testflight.apple.com/join/Qx7pL2aB');
  assert.ok(h.events.some((e) => e.type === 'attention'));

  await assert.rejects(h.attention.decide(card.id, 'approve', null), /done or retry/);
  const out = await h.attention.decide(card.id, 'done', null);
  assert.deepEqual(out, { decision: 'done', sentTo: null });
  await h.settle();
  assert.equal(h.attention.list('wE').length, 0, 'decided: the card is gone');
  const saved = getRequest(r.id)!;
  assert.equal(saved.status, 'done');
  assert.equal(saved.decision?.kind, 'done');
  assert.match(h.reports.at(-1) ?? '', /marked the ops work of "TestFlight upload" \[wE:t9\] done/);
});

test('a plan sent back for changes waits for the next delivery, which shows the card again', async () => {
  const h = harness();
  const r = newRequest('wE', 'Plan price alerts', null);
  r.outcome = 'plan';
  applyDelivery(r, readDelivery({ summary: 'Three PRs', artifactId: 'art-0123456789ab' }, 'plan', null));
  saveRequest(r);
  h.attention.soon();
  await h.settle();
  const id = `outcome:${r.id}`;
  assert.equal(h.attention.list('wE').find((i: AttentionItem) => i.id === id)?.kind, 'plan');
  await assert.rejects(h.attention.decide(id, 'request-changes', ''), /what to change/);
  await h.attention.decide(id, 'request-changes', 'email only in v1');
  await h.settle();
  assert.ok(!h.attention.list('wE').some((i: AttentionItem) => i.id === id));
  assert.equal(getRequest(r.id)!.status, 'in-progress');
  assert.match(h.reports.at(-1) ?? '', /Its tab is closed: reopen_session it and pass the note on/);

  const again = getRequest(r.id)!;
  applyDelivery(again, readDelivery({ summary: 'Email only now', artifactId: 'art-0123456789ab' }, 'plan', null));
  saveRequest(again);
  h.attention.soon();
  await h.settle();
  assert.equal(h.attention.list('wE').find((i: AttentionItem) => i.id === id)?.summary, 'Email only now');
});
