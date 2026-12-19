import assert from 'node:assert/strict';
import { test } from 'node:test';
import { SpawnTimer, errorReason, timingLine } from './spawn-timing.ts';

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

test('a failed line ends with the error: one line, redacted, capped; an ok line has none', () => {
  const err = new Error(`create refused\n  token ghp_abcdefghijklmnopqrstuvwxyz0123456789 ${'x'.repeat(500)}`);
  const line = timingLine('cloud', false, 5, [{ name: 'create', at: 0, ms: 5, failed: true }], 'req_1', err);
  assert.match(line, /^\[spawn\] cloud failed request=req_1 total=5ms create=5!@0 err="create refused token /);
  assert.ok(!line.includes('\n') && !line.includes('ghp_abcdefghij'));
  assert.ok(line.length < 300);
  assert.ok(line.endsWith('…"'));
  assert.equal(timingLine('cloud', true, 5, [], 'req_1', err), '[spawn] cloud ok request=req_1 total=5ms');
  assert.equal(timingLine('cloud', false, 5, []), '[spawn] cloud failed total=5ms');
});

test('errorReason takes a non-Error too, and x-access-token URLs are redacted', () => {
  assert.equal(errorReason('plain'), 'plain');
  assert.ok(!errorReason(new Error('fatal: https://x-access-token:ghs_abcdefghijklmnopqrstuvwxyz0123456789@github.com/a/b')).includes('ghs_abcdefghij'));
});
