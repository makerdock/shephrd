import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { MODEL_STOPPED, isTransient, modelGuard } from '../agent/lib/model-guard.ts';

const streamOf = (parts: unknown[]) => new ReadableStream({ start(c) { for (const p of parts) c.enqueue(p); c.close(); } });
const finish = { type: 'finish', usage: { inputTokens: { total: 120 }, outputTokens: { total: 7 } } };
const early = () => ({ stream: streamOf([{ type: 'text-delta', delta: 'Hel' }, { type: 'error', error: Object.assign(new Error('Response stream ended without a finish reason.'), { name: 'InvalidResponseDataError' }) }]) });
const ok = () => ({ stream: streamOf([{ type: 'text-delta', delta: 'Hello' }, finish]) });

async function run(calls: Array<() => unknown>) {
  const logs: string[] = [];
  const slept: number[] = [];
  let n = 0;
  const mw = modelGuard({ log: (l) => logs.push(l), sleep: async (ms) => void slept.push(ms), backoffMs: 5 });
  const go = async () => {
    const res = (await mw.wrapStream!({ doStream: async () => calls[n++]!() as never, doGenerate: null as never, params: {} as never, model: null as never })) as { stream: ReadableStream<{ type: string }> };
    const out: string[] = [];
    for await (const p of res.stream as unknown as AsyncIterable<{ type: string }>) out.push(p.type);
    return out;
  };
  return { go, logs, slept, calls: () => n };
}

describe('model guard', () => {
  it('retries a stream that ends early, once, after a backoff, and shows only the second try', async () => {
    const t = await run([early, ok]);
    assert.deepEqual(await t.go(), ['text-delta', 'finish']);
    assert.equal(t.calls(), 2);
    assert.deepEqual(t.slept, [5]);
  });

  it('retries a stream that just stops (no finish, no error chunk)', async () => {
    const t = await run([() => ({ stream: streamOf([{ type: 'text-delta', delta: 'x' }]) }), ok]);
    assert.deepEqual(await t.go(), ['text-delta', 'finish']);
  });

  it('retries a 503 and a network error thrown by the call', async () => {
    const t = await run([() => { throw Object.assign(new Error('Service Unavailable'), { statusCode: 503 }); }, ok]);
    assert.deepEqual(await t.go(), ['text-delta', 'finish']);
    const u = await run([() => { throw new TypeError('fetch failed'); }, ok]);
    assert.deepEqual(await u.go(), ['text-delta', 'finish']);
  });

  it('a second failure surfaces as a clear error, with no third try', async () => {
    const t = await run([early, early, ok]);
    await assert.rejects(t.go(), (e: Error) => e.message === MODEL_STOPPED && /finish reason/.test((e.cause as Error).message));
    assert.equal(t.calls(), 2);
  });

  it('does not retry a 4xx; the failed stream is handed on as it was', async () => {
    const bad = () => ({ stream: streamOf([{ type: 'error', error: Object.assign(new Error('bad key'), { statusCode: 401 }) }]) });
    const t = await run([bad, ok]);
    assert.deepEqual(await t.go(), ['error']);
    assert.equal(t.calls(), 1);
  });

  it('logs the input and output tokens of a call', async () => {
    const t = await run([ok]);
    await t.go();
    assert.match(t.logs[0]!, /usage input=120 output=7 attempt=1/);
  });

  it('classifies errors', () => {
    assert.equal(isTransient(Object.assign(new Error('x'), { statusCode: 429 })), true);
    assert.equal(isTransient(Object.assign(new Error('x'), { statusCode: 400 })), false);
    assert.equal(isTransient(Object.assign(new Error('x'), { name: 'AbortError' })), false);
    assert.equal(isTransient(new Error('boom')), false);
  });
});
