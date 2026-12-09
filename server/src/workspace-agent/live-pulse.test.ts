import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { livePulse } from './live-pulse.ts';

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

describe('livePulse', () => {
  it('coalesces a burst into one read, and reads again after a pulse that came mid-read', async () => {
    const reads: string[] = [];
    let release: () => void = () => {};
    const pulse = livePulse(async (k) => {
      reads.push(k);
      if (reads.length === 1) await new Promise<void>((r) => (release = r));
    }, 10);
    for (let i = 0; i < 50; i++) pulse('w1');
    await sleep(30);
    assert.deepEqual(reads, ['w1'], 'fifty pulses, one read');
    pulse('w1'); // while the first read is still running
    pulse('w2');
    release();
    await sleep(40);
    assert.deepEqual(reads.sort(), ['w1', 'w1', 'w2'], 'the mid-read pulse is read afterwards; keys are independent');
  });

  it('survives a failing read', async () => {
    let n = 0;
    const pulse = livePulse(async () => {
      if (++n === 1) throw new Error('eve down');
    }, 5);
    pulse('w');
    await sleep(20);
    pulse('w');
    await sleep(20);
    assert.equal(n, 2);
  });
});
