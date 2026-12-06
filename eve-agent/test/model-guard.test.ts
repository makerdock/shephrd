import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { MODEL_STOPPED, RESTART, afterRestart, isTransient, modelGuard } from '../agent/lib/model-guard.ts';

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

const txt = (id: string, ...deltas: string[]) => [{ type: 'text-start', id }, ...deltas.map((delta) => ({ type: 'text-delta', id, delta })), { type: 'text-end', id }];
const partial = () => ({ stream: streamOf([...txt('a', 'The sky ', 'is bl').slice(0, 3), { type: 'error', error: Object.assign(new Error('Response stream ended without a finish reason.'), { name: 'InvalidResponseDataError' }) }]) });
const whole = () => ({ stream: streamOf([...txt('a', 'The sky is blue.'), finish]) });

describe('model guard: streams live, retries without a doubled reply', () => {
  /** Runs the guard; `onLive` runs once the first try has been read in part, before it is allowed to fail. */
  async function live(calls: Array<() => unknown>) {
    const mw = modelGuard({ log: () => {}, sleep: async () => {}, backoffMs: 0 });
    const res = (await mw.wrapStream!({ doStream: async () => calls.shift()!() as never, doGenerate: null as never, params: {} as never, model: null as never })) as { stream: ReadableStream<{ type: string; delta?: string }> };
    const seen: Array<{ type: string; delta?: string }> = [];
    for await (const p of res.stream as unknown as AsyncIterable<{ type: string; delta?: string }>) seen.push(p);
    return seen;
  }
  const textOf = (parts: Array<{ type: string; delta?: string }>) => afterRestart(parts.filter((p) => p.type === 'text-delta').map((p) => p.delta).join(''));

  it('passes text chunks through before the failure, then the retried reply replaces the partial', async () => {
    // The first try is held open by the test: its chunks must reach the reader before it is allowed to fail.
    let fail!: () => void;
    const first = () => ({ stream: new ReadableStream({ start(c) { c.enqueue({ type: 'text-start', id: 'a' }); c.enqueue({ type: 'text-delta', id: 'a', delta: 'The sky ' }); c.enqueue({ type: 'text-delta', id: 'a', delta: 'is bl' }); fail = () => { c.enqueue({ type: 'error', error: Object.assign(new Error('Response stream ended without a finish reason.'), { name: 'InvalidResponseDataError' }) }); c.close(); }; } }) });
    const mw = modelGuard({ log: () => {}, sleep: async () => {}, backoffMs: 0 });
    const calls = [first, whole];
    const res = (await mw.wrapStream!({ doStream: async () => calls.shift()!() as never, doGenerate: null as never, params: {} as never, model: null as never })) as { stream: ReadableStream<{ type: string; delta?: string }> };
    const reader = res.stream.getReader();
    const live1: string[] = [];
    while (live1.length < 3) live1.push((await reader.read()).value!.delta ?? 'start');
    assert.deepEqual(live1, ['start', 'The sky ', 'is bl'], 'two deltas arrived while the first try was still open');
    fail();
    const parts = [...live1.slice(1).map((delta) => ({ type: 'text-delta', delta }))] as Array<{ type: string; delta?: string }>;
    for (;;) { const r = await reader.read(); if (r.done) break; parts.push(r.value); }
    assert.ok(parts.some((p) => p.delta === RESTART), 'the chat is told to start over');
    assert.equal(textOf(parts), 'The sky is blue.', 'one clean reply, not half and half');
    assert.equal(parts.at(-1)!.type, 'finish');
    const open = new Set<string>();
    for (const p of parts as Array<{ type: string; id?: string }>) {
      if (p.type === 'text-start') open.add(p.id!);
      if (p.type === 'text-end') open.delete(p.id!);
    }
    assert.equal(open.size, 0, 'every part is closed');
  });

  it('nothing streamed before the failure: the retry is invisible (no restart marker)', async () => {
    const parts = await live([() => ({ stream: streamOf([{ type: 'stream-start' }, { type: 'error', error: Object.assign(new Error('x'), { name: 'InvalidResponseDataError' }) }]) }), whole]);
    assert.ok(!parts.some((p) => p.delta === RESTART));
    assert.equal(textOf(parts), 'The sky is blue.');
  });

  it('a partial reply and a failed retry: the partial was streamed, then the stream errors with the clear message', async () => {
    const mw = modelGuard({ log: () => {}, sleep: async () => {}, backoffMs: 0 });
    const res = (await mw.wrapStream!({ doStream: async () => partial() as never, doGenerate: null as never, params: {} as never, model: null as never })) as { stream: ReadableStream };
    const got: string[] = [];
    await assert.rejects(async () => { for await (const p of res.stream as unknown as AsyncIterable<{ type: string; delta?: string }>) got.push(p.delta ?? p.type); }, (e: Error) => e.message === MODEL_STOPPED);
    assert.ok(got.includes('The sky '));
  });

  it('the history sent back to the model drops the failed try', async () => {
    const mw = modelGuard();
    const out = (await mw.transformParams!({ type: 'stream', params: { prompt: [{ role: 'assistant', content: [{ type: 'text', text: `The sky ${RESTART}The sky is blue.` }] }] } as never, model: null as never })) as { prompt: Array<{ content: Array<{ text: string }> }> };
    assert.equal(out.prompt[0]!.content[0]!.text, 'The sky is blue.');
  });
});

describe('model guard', () => {
  it('retries a stream that ends early, once, after a backoff, and shows only the second try', async () => {
    const t = await run([early, ok]);
    assert.deepEqual(await t.go(), ['text-delta', 'text-start', 'text-delta', 'text-end', 'text-delta', 'finish']);
    assert.equal(t.calls(), 2);
    assert.deepEqual(t.slept, [5]);
  });

  it('retries a stream that just stops (no finish, no error chunk)', async () => {
    const t = await run([() => ({ stream: streamOf([{ type: 'tool-call' }]) }), ok]);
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
