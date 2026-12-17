import assert from 'node:assert/strict';
import fs from 'node:fs';
import { describe, it } from 'node:test';
import { cheapModelBinary, WARM_IDLE_MS, warmCheapModel, WarmPool } from './cheap-model.ts';

describe('warming the cheap model at start', () => {
  it('finds the CLI binary the Agent SDK launches', () => {
    const bin = cheapModelBinary();
    assert.ok(bin, 'the SDK ships a binary for this platform');
    assert.match(bin, /@anthropic-ai\/claude-agent-sdk-[a-z0-9]+-[a-z0-9]+(-musl)?\/claude(\.exe)?$/);
    assert.ok(fs.statSync(bin).isFile());
  });

  it('no binary for a platform → null', () => {
    assert.equal(cheapModelBinary('plan9', 'mips'), null);
  });

  it('launches that binary once with --version (no model call) and reports the time', async () => {
    const calls: [string, string[]][] = [];
    const ms = await warmCheapModel(async (file, args) => {
      calls.push([file, args]);
    }, '/x/claude');
    assert.deepEqual(calls, [['/x/claude', ['--version']]]);
    assert.equal(typeof ms, 'number');
  });

  it('never throws: a failed launch still resolves, and no binary does nothing', async () => {
    assert.equal(typeof (await warmCheapModel(async () => Promise.reject(new Error('boom')), '/x/claude')), 'number');
    let ran = false;
    assert.equal(await warmCheapModel(async () => void (ran = true), null), null);
    assert.equal(ran, false);
  });

  it('the real launch runs and returns', async () => {
    const ms = await warmCheapModel();
    assert.equal(typeof ms, 'number');
  });
});

describe('the warm pool', () => {
  const ok = (text: string) => ({ type: 'result', subtype: 'success', result: text });
  const rig = (messages: (prompt: string, signal: AbortSignal) => AsyncIterable<unknown>) => {
    const s = { started: 0, closed: 0, asked: [] as string[], busy: false, now: 0, env: { TOKEN: 'a' } as Record<string, string | undefined>, fail: false };
    const pool = new WarmPool({
      start: async (options) => {
        if (s.fail) throw new Error('no CLI');
        s.started++;
        assert.deepEqual([options.model, options.maxTurns, options.tools, options.persistSession, options.settingSources], ['haiku', 1, [], false, []]);
        return {
          query: (p) => {
            s.asked.push(p as string);
            return messages(p as string, options.abortController!.signal) as never;
          },
          close: () => void s.closed++,
        };
      },
      busy: () => s.busy,
      env: () => s.env,
      now: () => s.now,
    });
    return { s, pool };
  };
  async function* says(...ms: unknown[]) {
    yield* ms;
  }

  it('answers from the waiting process, once; with none it says so', async () => {
    const { s, pool } = rig((p) => says({ type: 'assistant' }, ok(`re: ${p}`)));
    assert.equal(await pool.ask('early'), null);
    await Promise.all([pool.fill(), pool.fill()]);
    assert.equal(s.started, 1);
    assert.equal(await pool.ask('a'), 're: a');
    assert.equal(await pool.ask('b'), null, 'a process answers once');
    assert.deepEqual(s.asked, ['a']);
    pool.close();
  });

  it('any failure means a cold start: a dead process, an error result, a start that fails', async () => {
    const dead = rig(() => ({ [Symbol.asyncIterator]: () => ({ next: () => Promise.reject(new Error('exited')) }) }));
    await dead.pool.fill();
    assert.equal(await dead.pool.ask('a'), null);
    const login = rig(() => says({ ...ok('API Error: 401'), is_error: true }));
    await login.pool.fill();
    assert.equal(await login.pool.ask('a'), null);
    const none = rig(() => says(ok('x')));
    none.s.fail = true;
    await none.pool.fill();
    assert.equal(none.pool.ready, false);
  });

  it("an abort stops the run and is the caller's, not a reason to ask again", async () => {
    const { pool } = rig((_p, signal) => ({ [Symbol.asyncIterator]: () => ({ next: () => new Promise((_r, reject) => signal.addEventListener('abort', () => reject(new Error('aborted')))) }) }));
    await pool.fill();
    const ac = new AbortController();
    const asked = pool.ask('a', ac.signal);
    ac.abort();
    await assert.rejects(asked);
  });

  it('closed when idle, when the machine is busy, when the login changed, and for good', async () => {
    const { s, pool } = rig(() => says(ok('x')));
    await pool.fill();
    s.now = WARM_IDLE_MS;
    assert.equal(await pool.ask('a'), null);
    assert.equal(s.closed, 1);
    await pool.fill();
    s.busy = true;
    assert.equal(await pool.ask('a'), null);
    assert.equal(s.closed, 2);
    await pool.fill();
    assert.equal(s.started, 2, 'nothing is started on a busy machine');
    s.busy = false;
    await pool.fill();
    s.env = { TOKEN: 'b' };
    assert.equal(await pool.ask('a'), null);
    assert.equal(s.closed, 3);
    await pool.fill();
    pool.close();
    assert.equal(s.closed, 4);
    await pool.fill();
    assert.equal(s.started, 4);
  });
});
