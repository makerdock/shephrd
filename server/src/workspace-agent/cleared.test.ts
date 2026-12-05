import { test } from 'node:test';
import assert from 'node:assert/strict';
import type { AttentionItem, AttentionPr } from '@shephrd/shared';
import { allSettled, clearedEntry, clearedFor, clearedLabel, clearsOnMerge, endedRequest, saveCleared, CLEARED_MAX, CLEARED_TTL_MS } from './cleared.ts';

const item = (p: Partial<AttentionItem>): AttentionItem =>
  ({ id: 'x', workspaceId: 'wU', kind: 'pr', title: 'T', summary: 's', at: 0, orchestratorId: null, paneId: null, requestId: null, pr: null, options: [], actions: [], ...p }) as AttentionItem;
const pr = (n: number, state: AttentionPr['state']) => ({ url: `https://github.com/o/u/pull/${n}`, number: n, repo: 'o/u', title: `PR ${n}`, state }) as AttentionPr;

test('which cards a merge clears: PR, question and chat cards, never a live prompt', () => {
  assert.equal(clearsOnMerge(item({ kind: 'pr' })), true);
  assert.equal(clearsOnMerge(item({ kind: 'done' })), true);
  assert.equal(clearsOnMerge(item({ kind: 'answer', chat: { kind: 'answer' } as never })), true);
  assert.equal(clearsOnMerge(item({ kind: 'approval', chat: { kind: 'decision' } as never })), true);
  assert.equal(clearsOnMerge(item({ kind: 'blocked' })), false);
  assert.equal(clearsOnMerge(item({ kind: 'approval' })), false);
  assert.equal(clearsOnMerge(item({ kind: 'plan' })), false);
});

test('question cards whose request ended', () => {
  const done = item({ kind: 'done' });
  assert.equal(endedRequest(done, { status: 'done' }), 'request-done');
  assert.equal(endedRequest(done, { status: 'cancelled' }), 'request-cancelled');
  assert.equal(endedRequest(done, { status: 'in-progress' }), null);
  assert.equal(endedRequest(done, null), null);
  // A chat answer's request is "done" from the start: only a cancel ends its card.
  const chat = item({ kind: 'answer', chat: { kind: 'answer' } as never });
  assert.equal(endedRequest(chat, { status: 'done' }), null);
  assert.equal(endedRequest(chat, { status: 'cancelled' }), 'request-cancelled');
  assert.equal(endedRequest(item({ kind: 'pr' }), { status: 'cancelled' }), null, 'a PR card follows its PR');
  assert.equal(endedRequest(item({ kind: 'blocked' }), { status: 'done' }), null);
});

test('every covered PR merged or closed, labels and the history store', () => {
  const read = (m: Record<string, AttentionPr | null>) => (u: string) => m[u] ?? null;
  const a = pr(1, 'merged');
  const b = pr(2, 'open');
  const c = pr(3, 'closed');
  assert.equal(allSettled([a.url], read({ [a.url]: a })), 'merged');
  assert.equal(allSettled([a.url, b.url], read({ [a.url]: a, [b.url]: b })), null, 'one still open');
  assert.equal(allSettled([a.url, b.url], read({ [a.url]: a })), null, 'one unreadable');
  assert.equal(allSettled([], read({})), null);
  assert.equal(allSettled([c.url], read({ [c.url]: c })), 'closed', 'closed without merging, on GitHub or here');
  assert.equal(allSettled([a.url, c.url], read({ [a.url]: a, [c.url]: c })), 'closed', 'one merged, one closed');
  assert.equal(clearedLabel('closed', [{ number: 3 }]), 'Closed #3 · auto-dismissed');
  assert.equal(clearedLabel('triaged', []), 'No fix needed · auto-dismissed');
  assert.equal(clearedLabel('merged', [{ number: 155 }]), 'Merged #155 · auto-dismissed');
  assert.equal(clearedLabel('request-cancelled', []), 'Request cancelled · auto-dismissed');
  assert.equal(clearedEntry(item({ id: 'c' }), 'merged', [pr(9, 'merged'), pr(3, 'merged')], 5).label, 'Merged #3, #9 · auto-dismissed');

  // Newest first, pruned by age and count.
  const now = Date.now();
  saveCleared({ ...clearedEntry(item({ id: 'old' }), 'merged', [pr(1, 'merged')]), at: now - CLEARED_TTL_MS - 1 });
  for (let i = 0; i < CLEARED_MAX + 3; i++) saveCleared({ ...clearedEntry(item({ id: `n${i}` }), 'merged', [pr(i, 'merged')]), at: now - i });
  const list = clearedFor('wU', now);
  assert.equal(list.length, CLEARED_MAX);
  assert.equal(list[0]!.id, 'n0');
  assert.equal(list.some((c) => c.id === 'old'), false);
});
