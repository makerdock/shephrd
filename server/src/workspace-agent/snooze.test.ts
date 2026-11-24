import { test } from 'node:test';
import assert from 'node:assert/strict';
import { changed, validUntil } from './snooze.ts';

test('validUntil takes a future time up to 30 days out', () => {
  const now = 1_000_000;
  assert.equal(validUntil(now + 60_000, now), null);
  assert.match(validUntil(now, now) ?? '', /future/);
  assert.match(validUntil('soon', now) ?? '', /epoch/);
  assert.match(validUntil(Number.NaN, now) ?? '', /epoch/);
  assert.match(validUntil(now + 31 * 86_400_000, now) ?? '', /30 days/);
});

test('changed: a new question, turn or PR state wakes; a PR read failure or an unparsed question does not', () => {
  const k = { title: 'Lead: pick one?', pr: 'open:passing:null', turn: null };
  assert.equal(changed(k, { ...k }), false);
  assert.equal(changed(k, { ...k, title: 'Lead: another?' }), true);
  assert.equal(changed(k, { ...k, title: 'Lead is waiting on you' }), false);
  assert.equal(changed(k, { ...k, pr: 'open:failing:null' }), true);
  assert.equal(changed(k, { ...k, pr: null }), false);
  assert.equal(changed({ ...k, pr: null }, k), true, 'a PR appeared');
  assert.equal(changed(k, { ...k, turn: 5 }), true);
});
