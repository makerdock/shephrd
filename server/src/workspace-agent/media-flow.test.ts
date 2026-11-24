import { test } from 'node:test';
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import type { AttentionItem } from '@shephrd/shared';

/**
 * QA media on a "Needs you" card, through the real `Attention` feed and ledger: what the Session reported
 * (`RequestRecord.media`, the delivery's) comes first, deduped, and a card with none has no `media`.
 */

const realInterval = globalThis.setInterval;
globalThis.setInterval = ((fn: () => void, ms: number) => realInterval(fn, ms).unref()) as typeof setInterval;

const { Attention } = await import('./attention.ts');
const { getRequest, newRequest, saveRequest } = await import('./ledger.ts');
const { applyDelivery, readDelivery } = await import('./outcomes.ts');

test('a delivered outcome card carries its reported media, deduped, in order', async () => {
  const ws = { id: 'wM', name: 'Media', root: null, orchestrators: [] as unknown[] };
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
  const attention = new Attention(fleet as never, agents as never, {} as never, () => {});
  const settle = () => new Promise((r) => setTimeout(r, 1300));

  const shot = { kind: 'image' as const, url: '/api/media?path=%2Fx%2Fa.png', caption: 'Before', source: 'report' as const };
  const video = { kind: 'video' as const, url: 'https://github.com/user-attachments/assets/abc', caption: 'Flow', source: 'report' as const };
  const r = newRequest('wM', 'TestFlight upload', null);
  r.outcome = 'ops';
  r.media = [shot, video];
  const d = readDelivery({ summary: 'Build 57 is live', link: 'https://testflight.apple.com/join/x' }, 'ops', null);
  d.media = [video];
  applyDelivery(r, d);
  saveRequest(r);

  const plain = newRequest('wM', 'Answer', null);
  plain.outcome = 'answer';
  applyDelivery(plain, readDelivery({ summary: 'Yes.' }, 'answer', null));
  saveRequest(plain);

  await settle();
  const card = attention.list('wM').find((i: AttentionItem) => i.id === `outcome:${r.id}`)!;
  assert.deepEqual(card.media?.map((m) => m.caption), ['Before', 'Flow']);
  assert.equal(attention.list('wM').find((i: AttentionItem) => i.id === `outcome:${plain.id}`)!.media, undefined);
  assert.equal(getRequest(r.id)!.media?.length, 2);
});
