import assert from 'node:assert/strict';
import { test } from 'node:test';
import { CapGate, checkCaps, readCaps } from './caps.ts';

test('defaults: 4 boxes, $5 a day; env overrides; junk falls back', () => {
  assert.deepEqual(readCaps({}), { maxBoxes: 4, dailyUsd: 5 });
  assert.deepEqual(readCaps({ SHEPHRD_CLOUD_MAX: '2', SHEPHRD_CLOUD_DAILY_USD: '1.5' }), { maxBoxes: 2, dailyUsd: 1.5 });
  assert.deepEqual(readCaps({ SHEPHRD_CLOUD_MAX: 'lots', SHEPHRD_CLOUD_DAILY_USD: '-3' }), { maxBoxes: 4, dailyUsd: 5 });
});

test('concurrency cap refuses the fifth box', () => {
  const caps = { maxBoxes: 4, dailyUsd: 5 };
  assert.deepEqual(checkCaps(caps, 3, 0), { ok: true, warning: null });
  const d = checkCaps(caps, 4, 0);
  assert.equal(d.ok, false);
  assert.match((d as { reason: string }).reason, /SHEPHRD_CLOUD_MAX=4/);
});

test('daily cap: warn at 80%, refuse at 100%, refuse when spend is unknown', () => {
  const caps = { maxBoxes: 4, dailyUsd: 5 };
  assert.deepEqual(checkCaps(caps, 0, 3.99), { ok: true, warning: null });
  const warn = checkCaps(caps, 0, 4);
  assert.equal(warn.ok, true);
  assert.match((warn as { warning: string }).warning, /\$4\.00 of the \$5\.00/);
  const over = checkCaps(caps, 0, 5);
  assert.equal(over.ok, false);
  assert.match((over as { reason: string }).reason, /SHEPHRD_CLOUD_DAILY_USD/);
  assert.equal(checkCaps(caps, 0, null).ok, false);
});

test('a zero cap turns cloud Sessions off', () => {
  assert.equal(checkCaps({ maxBoxes: 0, dailyUsd: 5 }, 0, 0).ok, false);
  assert.equal(checkCaps({ maxBoxes: 4, dailyUsd: 0 }, 0, 0).ok, false);
});

test('CapGate runs one at a time, even after a failure', async () => {
  const gate = new CapGate();
  const order: string[] = [];
  const slow = (name: string, ms: number, fail = false) =>
    gate.run(async () => {
      order.push(`start ${name}`);
      await new Promise((r) => setTimeout(r, ms));
      order.push(`end ${name}`);
      if (fail) throw new Error(name);
      return name;
    });
  const results = await Promise.allSettled([slow('a', 20, true), slow('b', 1), slow('c', 1)]);
  assert.deepEqual(order, ['start a', 'end a', 'start b', 'end b', 'start c', 'end c']);
  assert.equal(results[0]!.status, 'rejected');
  assert.equal(results[2]!.status, 'fulfilled');
});
