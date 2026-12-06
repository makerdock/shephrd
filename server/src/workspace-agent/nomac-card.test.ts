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
