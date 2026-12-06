import { test } from 'node:test';
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import type { AttentionItem } from '@shephrd/shared';

/** The low-budget NoMac card (cloud/nomac.ts `nomacLowCard`) through the real `Attention` feed: one card, on the first Workspace, deduped, gone when the budget recovers. */

const realInterval = globalThis.setInterval;
globalThis.setInterval = ((fn: () => void, ms: number) => realInterval(fn, ms).unref()) as typeof setInterval;

const { Attention, nomacLow } = await import('./attention.ts');
const { nomacLowCard } = await import('../cloud/nomac.ts');

function harness(ids: string[]) {
  const workspaces = ids.map((id) => ({ id, name: id, root: null, orchestrators: [] as unknown[] }));
  const fleet = Object.assign(new EventEmitter(), {
    state: { workspaces },
    orchestrators: () => [],
    content: async () => null,
    channel: () => null,
    lastMessage: async () => null,
    publishStateSoon: () => {},
    refreshNow: () => {},
  });
  const agents = { state: () => ({ approval: null, lastActivityAt: 0 }), get: () => ({ report: () => {} }) };
  const attention = new Attention(fleet as never, agents as never, {} as never, () => {});
  attention.chatMessages = async () => [];
  const ids_ = (ws: string) => attention.list(ws).map((i: AttentionItem) => i.id);
  const shows = async (ws: string, want: string[]) => {
    const end = Date.now() + 15_000;
    while (Date.now() < end && JSON.stringify(ids_(ws)) !== JSON.stringify(want)) await new Promise((r) => setTimeout(r, 100));
    assert.deepEqual(ids_(ws), want);
  };
  return { attention, shows, fleet };
}

test('low NoMac credit raises one dismissable card, on the first Workspace only', async () => {
  const card = nomacLowCard(2, 0, 2)!;
  nomacLow.fn = async () => ({ ...card, at: 1 });
  // (severity rides along; the feed keys the dismissal on it)
  const h = harness(['wA', 'wB']);
  (h.fleet as EventEmitter).emit('change');
  await h.shows('wA', ['system:nomac-low']);
  await h.shows('wB', []);
  const item = h.attention.list('wA')[0]!;
  assert.equal(item.kind, 'system');
  assert.match(item.title, /NoMac credit is running low/);
  assert.deepEqual(item.actions, ['dismiss']);
});

test('no card while the budget is fine', async () => {
  nomacLow.fn = async () => null;
  const h = harness(['wC']);
  (h.fleet as EventEmitter).emit('change');
  await new Promise((r) => setTimeout(r, 1500));
  assert.deepEqual(h.attention.list('wC').map((i: AttentionItem) => i.id), []);
});

test('a dismissed card stays gone through the 2-minute refresh with new numbers; worse brings it back; clearing resets', async () => {
  const { nomacLowNow, resetNomacBudget } = await import('../cloud/nomac.ts');
  resetNomacBudget();
  let credit = 2.4;
  let now = 1_000_000;
  const runner = async () => ({ code: 0, stdout: `Mac credit:  $${credit.toFixed(2)} (9h of Mac time)\n`, stderr: '' });
  const spend = { capUsd: () => 50, today: async () => 0 };
  nomacLow.fn = () => nomacLowNow(runner, spend, true, now);
  const h = harness(['wD']);
  const rebuild = async () => {
    now += 121_000; // past the cache
    h.attention.soon();
    await new Promise((r) => setTimeout(r, 1500));
  };
  /** Rebuild until the list is `want` (a rebuild only runs on a change). */
  const settle = async (want: string[]) => {
    const end = Date.now() + 15_000;
    while (Date.now() < end && JSON.stringify(h.attention.list('wD').map((i: AttentionItem) => i.id)) !== JSON.stringify(want)) {
      h.attention.soon();
      await new Promise((r) => setTimeout(r, 300));
    }
    assert.deepEqual(h.attention.list('wD').map((i: AttentionItem) => i.id), want);
  };
  await settle(['system:nomac-low']);
  const first = h.attention.list('wD')[0]!;
  assert.ok(h.attention.dismiss('system:nomac-low'));
  assert.deepEqual(h.attention.list('wD').map((i: AttentionItem) => i.id), []);
  credit = 2.1; await rebuild();
  credit = 1.7; await rebuild();
  assert.deepEqual(h.attention.list('wD').map((i: AttentionItem) => i.id), [], 'numbers drifting must not bring it back');
  credit = 0.8; await rebuild();
  await settle(['system:nomac-low']); // under $1: worse
  credit = 9; await rebuild(); // recovered: the dismissal ends
  await settle([]);
  credit = 2; await rebuild();
  await settle(['system:nomac-low']); // came back after clearing
});

test('the card keeps one `at` while the condition lasts', async () => {
  const { nomacLowNow, resetNomacBudget } = await import('../cloud/nomac.ts');
  resetNomacBudget();
  const runner = async () => ({ code: 0, stdout: 'Mac credit:  $2.00 (1h of Mac time)\n', stderr: '' });
  const spend = { capUsd: () => 50, today: async () => 0 };
  const a = await nomacLowNow(runner, spend, true, 1_000);
  const b = await nomacLowNow(runner, spend, true, 500_000);
  assert.equal(a!.at, b!.at);
});

test("Dismiss works from both apps: the Mac's route falls through the load guard, and the phone's route accepts a system card", async () => {
  const express = (await import('express')).default;
  const { systemRouter } = await import('../system/routes.ts');
  nomacLow.fn = async () => nomacLowCard(2, 0, 2) && { ...nomacLowCard(2, 0, 2)!, at: 1 };
  const h = harness(['wE']);
  await h.shows('wE', ['system:nomac-low']);
  // The guard doesn't own `system:nomac-low`: it passes the request on instead of answering 404.
  const guard = { dismiss: () => false } as never;
  const app = express().use(express.json()).use(systemRouter(guard, {} as never, {} as never)).post('/attention/dismiss', (req, res) => res.json({ ok: h.attention.dismiss(req.body.id) }));
  const server = app.listen(0);
  try {
    const port = (server.address() as { port: number }).port;
    const res = await fetch(`http://127.0.0.1:${port}/attention/dismiss`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ id: 'system:nomac-low' }) });
    assert.deepEqual(await res.json(), { ok: true });
  } finally {
    server.close();
  }
  assert.deepEqual(h.attention.list('wE').map((i: AttentionItem) => i.id), []);
});

test('the phone can dismiss a system card (dismissSettled)', async () => {
  nomacLow.fn = async () => ({ ...nomacLowCard(0.5, 0, 2)!, at: 1 });
  const h = harness(['wF']);
  await h.shows('wF', ['system:nomac-low']);
  assert.equal(h.attention.dismissSettled('system:nomac-low'), true);
  assert.deepEqual(h.attention.list('wF').map((i: AttentionItem) => i.id), []);
});
