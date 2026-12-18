import assert from 'node:assert/strict';
import { test } from 'node:test';
import { SpawnTimer, timingLine } from './spawn-timing.ts';

test('overlapping stages show their own time and when they began; the total is the wall clock', async () => {
  let t = 1000;
  const timer = new SpawnTimer(() => t);
  let enriched = (_: string) => {};
  const enrich = timer.stage('enrich', () => new Promise<string>((r) => (enriched = r)));
  t += 10;
  await timer.stage('create', async () => void (t += 80));
  timer.add([{ name: 'box.git', ms: 30 }]);
  t += 110;
  enriched('x');
  assert.equal(await enrich, 'x');
  assert.equal(timer.line('cloud', true, 'req_1'), '[spawn] cloud ok request=req_1 total=200ms enrich=200@0 create=80@10 box.git=30');
});

test('a failed stage is marked and its error passes through; one still running has no time', async () => {
  let t = 0;
  const timer = new SpawnTimer(() => t);
  void timer.stage('enrich', () => new Promise(() => {}));
  await assert.rejects(timer.stage('create', async () => { t = 5; throw new Error('cap'); }), /cap/);
  assert.equal(timer.line('cloud', false), '[spawn] cloud failed total=5ms enrich=…@0 create=5!@0');
  assert.equal(timingLine('local', true, 1.6, []), '[spawn] local ok total=2ms');
});
