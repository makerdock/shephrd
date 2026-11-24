import { test } from 'node:test';
import assert from 'node:assert/strict';
import type { ChatMessage } from '@shephrd/shared';
import { pageOf, pageQuery } from './page.ts';

// The app opens a long chat at its newest page and walks back by cursor, instead of loading the whole thread.

const msgs: ChatMessage[] = Array.from({ length: 7 }, (_, i) => ({ id: `m${i}`, role: 'assistant', text: `${i}`, ts: i }) as ChatMessage);

test('the first page is the newest messages, oldest first, with a cursor to the page before', () => {
  const p = pageOf(msgs, { limit: 3 });
  assert.deepEqual(p.messages.map((m) => m.id), ['m4', 'm5', 'm6']);
  assert.deepEqual(p.page, { cursor: 'm4', hasMore: true });
});

test('walking back by cursor reaches the first message, then stops', () => {
  const two = pageOf(msgs, { limit: 3, before: 'm4' });
  assert.deepEqual(two.messages.map((m) => m.id), ['m1', 'm2', 'm3']);
  const three = pageOf(msgs, { limit: 3, before: two.page.cursor });
  assert.deepEqual(three.messages.map((m) => m.id), ['m0']);
  assert.deepEqual(three.page, { cursor: 'm0', hasMore: false });
});

test('a cursor that is gone gives an empty last page', () => {
  assert.deepEqual(pageOf(msgs, { limit: 3, before: 'nope' }), { messages: [], page: { cursor: null, hasMore: false } });
});

test('no limit in the query means the whole transcript', () => {
  assert.equal(pageQuery({}), null);
  assert.equal(pageQuery({ limit: 'x' }), null);
  assert.deepEqual(pageQuery({ limit: '50', before: 'm3' }), { limit: 50, before: 'm3' });
});
