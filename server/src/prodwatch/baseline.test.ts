import assert from 'node:assert/strict';
import { test } from 'node:test';
import {
  COOLDOWN_MS,
  DAY_MS,
  HOUR_MS,
  addSamples,
  baselineRate,
  cardedToday,
  emptyBaseline,
  isLearning,
  isSpike,
  markSeen,
  readBaseline,
  repeatOf,
  startOfDay,
} from './baseline.ts';

const T0 = Date.parse('2026-12-01T12:00:00Z');

test('baseline is the hourly mean over completed hours, over the observed span', () => {
  const b = emptyBaseline(T0);
  for (let h = 0; h < 10; h++) addSamples(b, T0 + h * HOUR_MS, 2);
  const now = T0 + 10 * HOUR_MS + 5 * 60_000;
  addSamples(b, now, 50); // the current partial hour does not count
  assert.equal(baselineRate(b, now), 2);
  assert.equal(baselineRate(emptyBaseline(T0), T0), 0);
});

test('samples older than 7 days drop out', () => {
  const b = emptyBaseline(T0);
  addSamples(b, T0, 100);
  addSamples(b, T0 + 8 * DAY_MS, 1);
  assert.equal(Object.keys(b.hours).length, 1);
});

test('spike: ≥ 3× baseline, above the floor, with a minimum sample', () => {
  assert.ok(isSpike({ hourCount: 30, baseline: 10, scanSample: 30 }));
  assert.ok(!isSpike({ hourCount: 29, baseline: 10, scanSample: 29 }), 'under 3×');
  assert.ok(!isSpike({ hourCount: 9, baseline: 0, scanSample: 9 }), 'under the absolute floor');
  assert.ok(isSpike({ hourCount: 10, baseline: 0, scanSample: 10 }), 'a quiet baseline leaves the floor to decide');
  assert.ok(!isSpike({ hourCount: 40, baseline: 1, scanSample: 4 }), 'under the minimum sample of this scan');
});

test('the first 24 h after the first scan is learning', () => {
  const b = emptyBaseline(T0);
  assert.ok(isLearning(b, T0 + DAY_MS - 1));
  assert.ok(!isLearning(b, T0 + DAY_MS));
});

test('readBaseline survives junk and markSeen is bounded and ordered', () => {
  assert.equal(readBaseline('nope', T0).learningSince, T0);
  assert.deepEqual(readBaseline({ learningSince: 5, seen: [1, 'a'] }, T0).seen, ['a']);
  const b = emptyBaseline(T0);
  for (let i = 0; i < 300; i++) markSeen(b, `fp${i}`);
  assert.equal(b.seen.length, 200);
  markSeen(b, 'fp150');
  assert.equal(b.seen.at(-1), 'fp150');
});

test('cooldown, regression and reopen rules', () => {
  const carded = { state: 'open' as const, cooldownUntil: T0 + COOLDOWN_MS };
  assert.equal(repeatOf(carded, T0 + HOUR_MS, 1000, 1), 'bump', 'inside the cooldown nothing reopens, however loud');
  assert.equal(repeatOf(carded, T0 + COOLDOWN_MS, 2, 1), 'bump', 'past the cooldown but no worse: still the same card');
  assert.equal(repeatOf(carded, T0 + COOLDOWN_MS, 3, 1), 'reopen', 'rate ≥ 3× the carded rate');
  assert.equal(repeatOf({ ...carded, state: 'resolved' }, T0 + COOLDOWN_MS, 1, 1), 'reopen', 'resolved, then back');
  assert.equal(repeatOf({ ...carded, state: 'resolved' }, T0 + HOUR_MS, 1, 1), 'bump', 'resolved but still cooling down');
  assert.equal(repeatOf({ ...carded, state: 'muted' }, T0 + 9 * COOLDOWN_MS, 99, 1), 'bump', 'muted stays muted');
  assert.equal(repeatOf({ state: 'open', cooldownUntil: null }, T0, 1, undefined), 'card', 'overflowed, never carded: try again');
  assert.equal(repeatOf({ state: 'dismissed', cooldownUntil: null }, T0, 1, undefined), 'bump');
  assert.equal(repeatOf({ ...carded, state: 'open' }, T0 + COOLDOWN_MS, 99, undefined), 'bump', 'no carded rate on record: only a resolve reopens');
});

test('cards a Workspace used today come from the cooldowns set today', () => {
  const now = T0;
  const slot = (ws: string, at: number) => ({ workspaceId: ws, cooldownUntil: at + COOLDOWN_MS });
  const list = [slot('a', now), slot('a', now - 1000), slot('b', now), slot('a', startOfDay(now) - 1), { workspaceId: 'a', cooldownUntil: null }];
  assert.equal(cardedToday(list, 'a', now), 2);
  assert.equal(cardedToday(list, 'b', now), 1);
});
