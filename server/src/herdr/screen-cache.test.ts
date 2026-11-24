import { test } from 'node:test';
import assert from 'node:assert/strict';
import { ScreenCache } from './screen-cache.ts';

// A pane shown from its screen was re-read on every poll (the app every 4 s while its tab is open, Status checks):
// an unchanged screen is now served from the cache, reads are spaced out, and concurrent reads share one.

function fake() {
  let clock = 0;
  const reads: string[] = [];
  const cache = new ScreenCache({
    now: () => clock,
    read: async (paneId, lines) => {
      reads.push(`${paneId}:${lines}`);
      return Array.from({ length: lines }, (_, i) => `line ${i}`).join('\n');
    },
  });
  return { cache, reads, advance: (ms: number) => (clock += ms) };
}

test('an unchanged screen is read once', async () => {
  const f = fake();
  await f.cache.get('p1', 300, 'rev1');
  f.advance(5_000);
  await f.cache.get('p1', 300, 'rev1');
  await f.cache.get('p1', 60, 'rev1');
  assert.equal(f.reads.length, 1);
});

test('a changed signal reads again, but never sooner than the minimum gap', async () => {
  const f = fake();
  await f.cache.get('p1', 60, 'rev1');
  f.advance(500);
  await f.cache.get('p1', 60, 'rev2');
  assert.equal(f.reads.length, 1, 'debounced');
  f.advance(2_000);
  await f.cache.get('p1', 60, 'rev2');
  assert.equal(f.reads.length, 2);
});

test('an old read is never trusted, even with the same signal', async () => {
  const f = fake();
  await f.cache.get('p1', 60, 'rev1');
  f.advance(20_000);
  await f.cache.get('p1', 60, 'rev1');
  assert.equal(f.reads.length, 2);
});

test('concurrent reads of one pane share one herdr call, and a smaller read is a tail of a bigger one', async () => {
  const f = fake();
  const [a, b] = await Promise.all([f.cache.get('p1', 300, 'r'), f.cache.get('p1', 300, 'r')]);
  assert.equal(f.reads.length, 1);
  assert.equal(a, b);
  const small = await f.cache.get('p1', 2, 'r');
  assert.equal(small, 'line 298\nline 299');
});
