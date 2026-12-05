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
const { clearedFor } = await import('./cleared.ts');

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
  const sent: string[] = [];
  const agents = { state: () => ({ approval: null, lastActivityAt: 0 }), get: () => ({ report: (t: string) => reports.push(t), send: (t: string) => sent.push(t) }) };
  const events: ServerEvent[] = [];
  const attention = new Attention(fleet as never, agents as never, {} as never, (ev) => events.push(ev));
  const settle = () => new Promise((r) => setTimeout(r, 1300));
  return { attention, reports, sent, events, settle };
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

test('a delivery that hands the user a command offers Approve / Not now; Approve with its Session closed goes to the Workspace agent as a tagged approval and is logged', async () => {
  const h = harness();
  const r = newRequest('wE', 'Install the skill', null);
  r.outcome = 'ops';
  r.sessions.push({ orchestratorId: 'wE:t5', paneId: 'wE:p5', label: 'Skill install' });
  const command = 'cp -r /tmp/skill /root/.claude/skills/ && npm install';
  applyDelivery(r, readDelivery({ summary: 'Blocked by the permission check', command }, 'ops', 'wE:t5'));
  saveRequest(r);
  h.attention.soon();
  await h.settle();
  const id = `outcome:${r.id}`;
  const card = h.attention.list('wE').find((i: AttentionItem) => i.id === id);
  assert.equal(card?.title, 'Needs you to act: Skill install');
  assert.deepEqual(card?.actions, ['approve-step', 'not-now', 'done', 'dismiss']);
  await assert.rejects(h.attention.decide(id, 'approve', null), /approve-step or not-now or done or retry/);

  const before = Date.now();
  const out = await h.attention.decide(id, 'approve-step', null);
  assert.deepEqual(out, { decision: 'approve-step', sentTo: null });
  const saved = getRequest(r.id)!;
  assert.equal(saved.status, 'in-progress', 'the step is being done: the request is not done');
  assert.equal(saved.decision?.kind, 'approve-step');
  assert.equal(saved.decision?.by, 'user');
  assert.ok((saved.decision?.at ?? 0) >= before);
  assert.equal(h.sent.length, 1, 'the Workspace agent is sent a turn of its own');
  assert.ok(h.sent[0]);
  assert.match(h.sent[0]!, /^\[shephrd approval\]/);
  assert.ok(h.sent[0]!.includes(command), 'with the exact command');
  const logged = clearedFor('wE').find((c) => c.id === id);
  assert.equal(logged?.reason, 'approved');
  assert.match(logged?.label ?? '', /^Approved by you: cp -r/);
  assert.equal(logged?.at, saved.decision?.at);
  await h.settle();
  assert.ok(!h.attention.list('wE').some((i: AttentionItem) => i.id === id));
});

test('Not now on a step runs nothing, tells nobody to run it, closes the request and is logged', async () => {
  const h = harness();
  const r = newRequest('wE', 'Install the skill', null);
  r.outcome = 'ops';
  applyDelivery(r, readDelivery({ summary: 'Blocked', command: 'rm -rf /tmp/x' }, 'ops', null));
  saveRequest(r);
  h.attention.soon();
  await h.settle();
  const id = `outcome:${r.id}`;
  await h.attention.decide(id, 'not-now', null);
  assert.equal(h.sent.length, 0);
  assert.match(h.reports.at(-1) ?? '', /said not now.*Nothing was run/);
  assert.equal(getRequest(r.id)!.status, 'done');
  assert.equal(clearedFor('wE').find((c) => c.id === id)?.reason, 'declined');
});

test('an ops delivery without a command still offers Done / Retry only', async () => {
  const h = harness();
  const r = newRequest('wE', 'Deploy', null);
  r.outcome = 'ops';
  applyDelivery(r, readDelivery({ summary: 'Deployed', link: 'https://example.com/run/1' }, 'ops', null));
  saveRequest(r);
  h.attention.soon();
  await h.settle();
  const id = `outcome:${r.id}`;
  await assert.rejects(h.attention.decide(id, 'approve-step', null), /done or retry/);
});
