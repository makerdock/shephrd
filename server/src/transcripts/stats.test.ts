import assert from 'node:assert/strict';
import { test } from 'node:test';
import { stats } from './stats.ts';

test('cloud mirror panes are counted as expected, apart from real misses, in the snapshot and the log line', () => {
  for (let i = 0; i < 5; i++) stats.fallback('w1:p6G', 'cloud-pane', null, '/work');
  stats.fallback('w1:p9', 'no-session');
  stats.fallback('w1:p9', 'no-session');
  const s = stats.snapshot();
  assert.equal(s.fallbacks.total, 7);
  assert.equal(s.fallbacks.expected, 5);
  const line = stats.summary();
  assert.match(line, /fallbacks: 2 misses \(no-session 2\); top w1:p9 2 \(no-session\); 5 expected \(cloud-pane 5\)/);
  assert.ok(!/top w1:p6G/.test(line));
});
