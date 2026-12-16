import { after, describe, it } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { HerdrError, deliverWhenReady, onUndelivered, promptAgent } from './client.ts';

// Runs under `npm test`. Never touches the user's herdr: a scripted fake herdr on a temp socket. Its answers are the ones a
// live herdr 0.9.5 gave on 2026-12-16 (`agent.prompt` with `wait` → `agent_prompted` with the agent, or `timeout`
// "timed out waiting for agent status"; `agent.get` on a shell → `agent_not_found`).

const dir = fs.mkdtempSync(path.join(os.tmpdir().length > 60 ? '/tmp' : os.tmpdir(), 'shp-'));
after(() => fs.rmSync(dir, { recursive: true, force: true }));
let n = 0;

type Answer = { result: unknown } | { error: { code: string; message: string } } | 'silent';
type Call = { method: string; params: Record<string, any> };

async function fakeHerdr(answer: (c: Call) => Answer | Promise<Answer>): Promise<{ sock: string; calls: Call[]; close(): void }> {
  const sock = path.join(dir, `h${++n}.sock`);
  const calls: Call[] = [];
  const srv = net.createServer((c) => {
    c.setEncoding('utf8');
    let buf = '';
    c.on('data', async (d: string) => {
      buf += d;
      const nl = buf.indexOf('\n');
      if (nl < 0) return;
      const req = JSON.parse(buf.slice(0, nl)) as { id: string; method: string; params: Record<string, any> };
      const call = { method: req.method, params: req.params };
      calls.push(call);
      const a = await answer(call);
      if (a !== 'silent') c.write(JSON.stringify({ id: req.id, ...a }) + '\n');
    });
    c.on('error', () => {});
  });
  await new Promise<void>((r) => srv.listen(sock, () => r()));
  return { sock, calls, close: () => srv.close() };
}

const agent = (agent_status: string) => ({ result: { type: 'agent_info', agent: { agent: 'claude', agent_status, pane_id: 'w1:p1' } } });
const prompted = (agent_status: string) => ({ result: { type: 'agent_prompted', agent: { agent: 'claude', agent_status, pane_id: 'w1:p1' } } });
const err = (code: string, message = code) => ({ error: { code, message } });
const prompts = (calls: Call[]) => calls.filter((c) => c.method === 'agent.prompt');

describe('promptAgent: proof that the agent picked the Message up', () => {
  it('wire-exact: asks herdr to submit and wait until working, within the deadline', async () => {
    const h = await fakeHerdr((c) => (c.method === 'agent.get' ? agent('idle') : prompted('working')));
    const out = await promptAgent('w1:p1', 'hello', { socketPath: h.sock, confirmMs: 30_000, now: () => 1_000 });
    h.close();
    assert.equal(out, 'picked_up');
    assert.deepEqual(h.calls, [
      { method: 'agent.get', params: { target: 'w1:p1' } },
      { method: 'agent.prompt', params: { target: 'w1:p1', text: 'hello', wait: { until: ['working'], timeout_ms: 30_000 } } },
    ]);
  });

  it('an agent already mid-turn gets a plain prompt: queued, no wait', async () => {
    const h = await fakeHerdr((c) => (c.method === 'agent.get' ? agent('working') : prompted('working')));
    const out = await promptAgent('w1:p1', 'more', { socketPath: h.sock });
    h.close();
    assert.equal(out, 'queued');
    assert.deepEqual(prompts(h.calls).map((c) => c.params), [{ target: 'w1:p1', text: 'more' }]);
  });

  it('a stall is recovered with agent.wait on what is left of the same deadline, and is never sent twice', async () => {
    let t = 0;
    const h = await fakeHerdr((c) => {
      if (c.method === 'agent.get') return agent('idle');
      if (c.method === 'agent.prompt') {
        t += 25_000; // herdr spent 25 s before giving up on seeing it submitted
        return err('agent_prompt_stalled', 'prompt stalled');
      }
      return agent('working');
    });
    const out = await promptAgent('w1:p1', 'hello', { socketPath: h.sock, confirmMs: 30_000, now: () => t });
    h.close();
    assert.equal(out, 'picked_up');
    assert.equal(prompts(h.calls).length, 1);
    const wait = h.calls.find((c) => c.method === 'agent.wait')!;
    // Absolute deadline: 5 s left, not a fresh 30 s.
    assert.deepEqual(wait.params, { target: 'w1:p1', until: ['working'], timeout_ms: 5_000 });
  });

  it('a stall with no time left is unconfirmed, with no wait and no second prompt', async () => {
    let t = 0;
    const h = await fakeHerdr((c) => {
      if (c.method === 'agent.get') return agent('idle');
      t += 31_000;
      return err('agent_prompt_stalled');
    });
    const out = await promptAgent('w1:p1', 'hello', { socketPath: h.sock, confirmMs: 30_000, now: () => t });
    h.close();
    assert.equal(out, 'unconfirmed');
    assert.deepEqual(h.calls.map((c) => c.method), ['agent.get', 'agent.prompt']);
  });

  it("herdr's own timeout (submitted, never seen working) is unconfirmed, not an error", async () => {
    const h = await fakeHerdr((c) => (c.method === 'agent.get' ? agent('idle') : err('timeout', 'timed out waiting for agent status')));
    const out = await promptAgent('w1:p1', 'hello', { socketPath: h.sock, confirmMs: 1_000 });
    h.close();
    assert.equal(out, 'unconfirmed');
    assert.equal(prompts(h.calls).length, 1);
  });

  it("herdr not answering after the request went out is prompt_uncertain (may have been typed)", async () => {
    const h = await fakeHerdr((c) => (c.method === 'agent.get' ? agent('idle') : 'silent'));
    await assert.rejects(
      promptAgent('w1:p1', 'hello', { socketPath: h.sock, confirmMs: 50 }),
      (e: HerdrError) => e.code === 'prompt_uncertain' && /before sending it again/.test(e.message),
    );
    h.close();
  });

  it("herdr's refusals stand, with their codes (nothing was submitted)", async () => {
    for (const code of ['agent_blocked', 'agent_not_ready', 'agent_not_found']) {
      const h = await fakeHerdr((c) => (c.method === 'agent.get' ? agent('idle') : err(code)));
      await assert.rejects(promptAgent('w1:p1', 'hello', { socketPath: h.sock }), (e: HerdrError) => e.code === code && e.fromHerdr === true);
      h.close();
    }
  });

  it('confirmMs 0 submits without waiting (a sweep over many panes)', async () => {
    const h = await fakeHerdr((c) => (c.method === 'agent.get' ? agent('idle') : prompted('idle')));
    assert.equal(await promptAgent('w1:p1', 'note', { socketPath: h.sock, confirmMs: 0 }), 'unconfirmed');
    h.close();
    assert.deepEqual(prompts(h.calls).map((c) => c.params), [{ target: 'w1:p1', text: 'note' }]);
  });
});

describe('deliverWhenReady: a first Message that never got through is reported', () => {
  const told: [string, string][] = [];
  onUndelivered((pane, reason) => told.push([pane, reason]));

  it('a pane that is gone is reported, not just logged', async () => {
    told.length = 0;
    const h = await fakeHerdr(() => err('agent_not_found', 'agent target w1:p9 not found'));
    assert.equal(await deliverWhenReady('w1:p9', 'brief', 60_000, { socketPath: h.sock, pollMs: 5 }), null);
    h.close();
    assert.equal(told.length, 1);
    assert.match(told[0]![1], /gone.*not sent/);
  });

  it('a brief sent but not seen picked up is reported once and never sent again', async () => {
    told.length = 0;
    const h = await fakeHerdr((c) => {
      if (c.method === 'agent.get') return { result: { agent: { agent: 'claude', agent_status: 'idle', interactive_ready: true } } };
      if (c.method === 'pane.read') return { result: { read: { text: '❯ ' } } };
      return err('timeout', 'timed out waiting for agent status');
    });
    assert.equal(await deliverWhenReady('w1:p1', 'brief', 60_000, { socketPath: h.sock, pollMs: 5 }), 'unconfirmed');
    h.close();
    assert.equal(prompts(h.calls).length, 1);
    assert.equal(told.length, 1);
    assert.match(told[0]![1], /not sent again/);
  });

  it('a brief picked up is not reported', async () => {
    told.length = 0;
    const h = await fakeHerdr((c) => {
      if (c.method === 'agent.get') return { result: { agent: { agent: 'claude', agent_status: 'idle', interactive_ready: true } } };
      if (c.method === 'pane.read') return { result: { read: { text: '❯ ' } } };
      return prompted('working');
    });
    assert.equal(await deliverWhenReady('w1:p1', 'brief', 60_000, { socketPath: h.sock, pollMs: 5 }), 'picked_up');
    h.close();
    assert.equal(told.length, 0);
  });
});
