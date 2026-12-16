import assert from 'node:assert/strict';
import { test } from 'node:test';
import { MAX_LINE_BYTES, OutboxDedupe, isStale, parseOutboxChunk, readEntry, stateForHook } from './outbox.ts';

const line = (o: unknown) => `${JSON.stringify(o)}\n`;

test('parses complete lines and leaves a partial trailing line for the next read', () => {
  const a = line({ id: '1-a', ts: 1, kind: 'report', body: { status: 'started', summary: 'hi' } });
  const b = line({ id: '2-b', ts: 2, kind: 'hook', body: { event: 'Stop' } });
  const partial = '{"id":"3-c","kind":"pl';
  const out = parseOutboxChunk(a + b + partial);
  assert.equal(out.entries.length, 2);
  assert.equal(out.consumed, Buffer.byteLength(a + b));
  assert.deepEqual(out.entries.map((e) => e.id), ['1-a', '2-b']);
  assert.equal(out.rejected, 0);
});

test('no newline at all consumes nothing', () => {
  assert.deepEqual(parseOutboxChunk('{"id":"x"'), { entries: [], consumed: 0, rejected: 0 });
});

test('consumed counts bytes, not characters (multi-byte text)', () => {
  const a = line({ id: 'u-1', ts: 1, kind: 'report', body: { summary: 'done — ✓ shipped' } });
  assert.equal(parseOutboxChunk(a).consumed, Buffer.byteLength(a));
});

test('rejects unknown kinds, bad ids, non-object bodies, garbage and oversized lines', () => {
  assert.equal(readEntry(JSON.stringify({ id: 'a', kind: 'exec', body: {} })), null);
  assert.equal(readEntry(JSON.stringify({ id: 'a b', kind: 'report', body: {} })), null);
  assert.equal(readEntry(JSON.stringify({ id: 'a', kind: 'report', body: 'x' })), null);
  assert.equal(readEntry(JSON.stringify({ id: 'a', kind: 'report', body: [] })), null);
  assert.equal(readEntry('not json'), null);
  assert.equal(readEntry('[1,2]'), null);
  // A route field is ignored: the kind alone decides where it goes.
  assert.deepEqual(readEntry(JSON.stringify({ id: 'a', kind: 'plan', route: '/api/sessions/x/close', body: {} })), { id: 'a', ts: 0, kind: 'plan', body: {}, v: null });
  const big = line({ id: 'big', kind: 'report', body: { summary: 'x'.repeat(MAX_LINE_BYTES) } });
  const out = parseOutboxChunk(big + line({ id: 'ok', kind: 'hook', body: { event: 'Stop' } }));
  assert.equal(out.rejected, 1);
  assert.deepEqual(out.entries.map((e) => e.id), ['ok']);
  assert.equal(out.consumed, Buffer.byteLength(big) + Buffer.byteLength(line({ id: 'ok', kind: 'hook', body: { event: 'Stop' } })));
});

test('dedupe admits an id once per box, and boxes are independent', () => {
  const d = new OutboxDedupe();
  assert.equal(d.admit('b1', 'x'), true);
  assert.equal(d.admit('b1', 'x'), false);
  assert.equal(d.admit('b2', 'x'), true);
  d.forget('b1');
  assert.equal(d.admit('b1', 'x'), true);
});

test('dedupe is bounded: the oldest ids are forgotten past max', () => {
  const d = new OutboxDedupe(3);
  for (const id of ['a', 'b', 'c', 'd']) d.admit('b', id);
  assert.equal(d.admit('b', 'd'), false);
  assert.equal(d.admit('b', 'a'), true);
});

test('hook events map to herdr states', () => {
  assert.equal(stateForHook('UserPromptSubmit'), 'working');
  assert.equal(stateForHook('PostToolUse'), 'working');
  assert.equal(stateForHook('Notification'), null, 'an idle notification is not a prompt waiting for an answer');
  assert.equal(stateForHook('Stop'), 'idle');
  assert.equal(stateForHook('SubagentStop'), null);
  assert.equal(stateForHook('PreToolUse'), 'working');
  assert.equal(stateForHook('PreCompact'), 'working');
  assert.equal(stateForHook('SessionStart'), null);
  assert.equal(stateForHook(undefined), null);
});

test('only reports go stale', () => {
  const now = 10 * 3600_000;
  assert.equal(isStale({ id: 'a', ts: 1, kind: 'report', body: {}, v: null }, now), true);
  assert.equal(isStale({ id: 'a', ts: 1, kind: 'hook', body: {}, v: null }, now), false);
  assert.equal(isStale({ id: 'a', ts: now - 60_000, kind: 'report', body: {}, v: null }, now), false);
});
