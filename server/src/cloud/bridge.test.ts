import { agentGone } from './agent-live.ts';
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { CloudBridge, type PaneAgentState } from './bridge.ts';
import { FakeProvider } from './provider.ts';

/** A fake box whose outbox is a string; the read script's offset is parsed back out of it. */
function harness() {
  const p = new FakeProvider();
  let outbox = '';
  p.handlers.push({
    match: 'outbox.jsonl',
    reply: (_box, script) => {
      const m = /tail -c \+(\d+)/.exec(script);
      const offset = m ? Number(m[1]) - 1 : 0;
      const buf = Buffer.from(outbox);
      return { code: 0, stdout: `${buf.length}\n${buf.length > offset ? buf.subarray(offset).toString() : ''}`, stderr: '' };
    },
  });
  const delivered: { route: string; pane: string; body: Record<string, unknown> }[] = [];
  const states: { pane: string; state: PaneAgentState }[] = [];
  let now = 1_000_000;
  const offsets = new Map<string, number>();
  const bridge = new CloudBridge(p, {
    loopback: async ({ route, paneId, body }) => {
      delivered.push({ route, pane: paneId, body: body ?? {} });
      return { status: 200, body: { ok: true } };
    },
    reportState: async (pane, state) => void states.push({ pane, state }),
    offsets: { load: (b) => offsets.get(b) ?? 0, save: (b, o) => void offsets.set(b, o) },
    now: () => now,
    idleCheckMs: 30_000,
    leaseTtlSec: 180,
  });
  return {
    p,
    bridge,
    delivered,
    states,
    offsets,
    write: (o: unknown) => (outbox += `${JSON.stringify(o)}\n`),
    writeRaw: (s: string) => (outbox += s),
    truncate: () => (outbox = ''),
    advance: (ms: number) => (now += ms),
    get now() {
      return now;
    },
  };
}

test('delivers each entry once to its fixed route as the mirror pane, and maps hooks to states', async () => {
  const h = harness();
  const box = (await h.p.create({ name: 'b', snapshot: null, template: 't', vcpus: 2, memMib: 4096, env: {}, secrets: [], meta: { shephrd: '1' }, autoSuspendMin: 10, deleteAfterHours: 24 })).id;
  h.bridge.track(box, 'wH:p9');
  h.write({ id: '1-a', ts: h.now, kind: 'report', body: { status: 'started', summary: 'on it' } });
  h.write({ id: '2-b', ts: h.now, kind: 'hook', body: { event: 'Notification', message: 'waiting' } });
  await h.bridge.tick();
  assert.deepEqual(h.delivered.map((d) => [d.route, d.pane]), [
    ['/api/mcp/report', 'wH:p9'],
    ['/api/hooks/claude', 'wH:p9'],
  ]);
  assert.deepEqual(h.states, [], 'a Notification (idle or not) is delivered but never reports a state, blocked least of all');
  assert.equal(h.bridge.stateOf('wH:p9'), 'working', 'and the tracked state is left as it was');
  // Nothing new: nothing re-delivered.
  await h.bridge.tick();
  assert.equal(h.delivered.length, 2);
  h.write({ id: '3-c', ts: h.now, kind: 'hook', body: { event: 'Stop' } });
  await h.bridge.tick();
  assert.equal(h.delivered.length, 3);
  assert.deepEqual(h.states.at(-1), { pane: 'wH:p9', state: 'idle' });
  assert.equal(h.bridge.stateOf('wH:p9'), 'idle');
});

test('a partial line waits for its end, and a repeated id is delivered once', async () => {
  const h = harness();
  const box = (await h.p.create({ name: 'b', snapshot: null, template: 't', vcpus: 2, memMib: 4096, env: {}, secrets: [], meta: { shephrd: '1' }, autoSuspendMin: 10, deleteAfterHours: 24 })).id;
  h.bridge.track(box, 'p1');
  h.write({ id: 'x1', ts: h.now, kind: 'plan', body: { title: 'P' } });
  h.writeRaw('{"id":"x2","ts":1,"kind":"rep');
  await h.bridge.tick();
  assert.deepEqual(h.delivered.map((d) => d.route), ['/api/mcp/plan']);
  h.writeRaw('ort","body":{"summary":"late"}}\n');
  await h.bridge.tick();
  assert.deepEqual(h.delivered.map((d) => d.route), ['/api/mcp/plan', '/api/mcp/report']);
  // The plugin retried a write: same id again.
  h.write({ id: 'x2', ts: 1, kind: 'report', body: { summary: 'late' } });
  await h.bridge.tick();
  assert.equal(h.delivered.length, 2);
});

test('the persisted offset prevents re-delivery after a restart', async () => {
  const h = harness();
  const box = (await h.p.create({ name: 'b', snapshot: null, template: 't', vcpus: 2, memMib: 4096, env: {}, secrets: [], meta: { shephrd: '1' }, autoSuspendMin: 10, deleteAfterHours: 24 })).id;
  h.bridge.track(box, 'p1');
  h.write({ id: 'a', ts: h.now, kind: 'report', body: { summary: 's' } });
  await h.bridge.tick();
  assert.equal(h.delivered.length, 1);
  // "Restart": a new bridge over the same offset store.
  const again = new CloudBridge(h.p, { loopback: async ({ route, paneId, body }) => (h.delivered.push({ route, pane: paneId, body: body ?? {} }), { status: 200, body: {} }), reportState: async () => {}, offsets: { load: (b) => h.offsets.get(b) ?? 0, save: (b, o) => void h.offsets.set(b, o) } });
  again.track(box, 'p1');
  await again.tick();
  assert.equal(h.delivered.length, 1);
});

test('a truncated outbox resets the offset', async () => {
  const h = harness();
  const box = (await h.p.create({ name: 'b', snapshot: null, template: 't', vcpus: 2, memMib: 4096, env: {}, secrets: [], meta: { shephrd: '1' }, autoSuspendMin: 10, deleteAfterHours: 24 })).id;
  h.bridge.track(box, 'p1');
  h.write({ id: 'a', ts: h.now, kind: 'report', body: { summary: 's' } });
  await h.bridge.tick();
  h.truncate();
  h.write({ id: 'b', ts: h.now, kind: 'report', body: { summary: 't' } });
  // Shorter file than the offset? Not here (same length) — make it shorter.
  h.truncate();
  await h.bridge.tick();
  assert.equal(h.offsets.get(box), 0);
  h.write({ id: 'b', ts: h.now, kind: 'report', body: { summary: 't' } });
  await h.bridge.tick();
  assert.deepEqual(h.delivered.map((d) => d.body.summary), ['s', 't']);
});

test('holds an activity lease while working and drops it when idle', async () => {
  const h = harness();
  const box = (await h.p.create({ name: 'b', snapshot: null, template: 't', vcpus: 2, memMib: 4096, env: {}, secrets: [], meta: { shephrd: '1' }, autoSuspendMin: 10, deleteAfterHours: 24 })).id;
  h.bridge.track(box, 'p1');
  await h.bridge.tick();
  assert.equal(h.p.leases.get(`${box}/shephrd-turn`), 180);
  const leasesBefore = h.p.calls.filter((c) => c.op === 'lease').length;
  h.advance(30_000);
  await h.bridge.tick();
  assert.equal(h.p.calls.filter((c) => c.op === 'lease').length, leasesBefore, 'not renewed before half-life');
  h.advance(70_000);
  await h.bridge.tick();
  assert.equal(h.p.calls.filter((c) => c.op === 'lease').length, leasesBefore + 1, 'renewed at half-life');
  h.write({ id: 's', ts: h.now, kind: 'hook', body: { event: 'Stop' } });
  await h.bridge.tick();
  assert.equal(h.p.leases.size, 0);
});

test('idle: reads only a running box, never wakes a paused one, and reports a gone box as unknown', async () => {
  const h = harness();
  const box = (await h.p.create({ name: 'b', snapshot: null, template: 't', vcpus: 2, memMib: 4096, env: {}, secrets: [], meta: { shephrd: '1' }, autoSuspendMin: 10, deleteAfterHours: 24 })).id;
  h.bridge.track(box, 'p1', 'idle');
  h.p.boxes.get(box)!.state = 'paused';
  h.advance(31_000);
  await h.bridge.tick();
  assert.equal(h.p.calls.filter((c) => c.op === 'exec').length, 0);
  assert.equal(h.p.boxes.get(box)!.state, 'paused');
  // Woken by someone typing in the mirror pane: the next idle check reads it.
  h.p.boxes.get(box)!.state = 'running';
  h.write({ id: 'u', ts: h.now, kind: 'hook', body: { event: 'UserPromptSubmit' } });
  await h.bridge.tick();
  assert.equal(h.p.calls.filter((c) => c.op === 'exec').length, 0, 'idle checks are rate-limited');
  h.advance(31_000);
  await h.bridge.tick();
  assert.equal(h.bridge.stateOf('p1'), 'working');
  // Gone.
  h.write({ id: 'st', ts: h.now, kind: 'hook', body: { event: 'Stop' } });
  await h.bridge.tick();
  h.p.boxes.delete(box);
  h.advance(31_000);
  await h.bridge.tick();
  assert.deepEqual(h.states.at(-1), { pane: 'p1', state: 'unknown' });
});

test('markWorking makes an idle pane poll every tick', async () => {
  const h = harness();
  const box = (await h.p.create({ name: 'b', snapshot: null, template: 't', vcpus: 2, memMib: 4096, env: {}, secrets: [], meta: { shephrd: '1' }, autoSuspendMin: 10, deleteAfterHours: 24 })).id;
  h.bridge.track(box, 'p1', 'idle');
  h.bridge.markWorking('p1');
  await h.bridge.tick();
  assert.equal(h.p.calls.filter((c) => c.op === 'exec').length, 1);
});

test('a hook whose delivery times out is retried with backoff; an HTTP error status is not', async () => {
  const p = new FakeProvider();
  let outbox = '';
  p.handlers.push({
    match: 'outbox.jsonl',
    reply: (_box, script) => {
      const m = /tail -c \+(\d+)/.exec(script);
      const offset = m ? Number(m[1]) - 1 : 0;
      const buf = Buffer.from(outbox);
      return { code: 0, stdout: `${buf.length}\n${buf.length > offset ? buf.subarray(offset).toString() : ''}`, stderr: '' };
    },
  });
  const calls: string[] = [];
  let failures = 2;
  const bridge = new CloudBridge(p, {
    loopback: async ({ body }) => {
      calls.push(String((body as { event?: string }).event));
      if ((body as { event?: string }).event === 'Stop' && failures-- > 0) throw new Error('The operation was aborted due to timeout');
      return { status: (body as { event?: string }).event === 'Bad' ? 500 : 200, body: {} };
    },
    reportState: async () => {},
    offsets: { load: () => 0, save: () => {} },
    deliverBackoffMs: 1,
  });
  const box = (await p.create({ name: 'b', snapshot: null, template: 't', vcpus: 2, memMib: 4096, env: {}, secrets: [], meta: { shephrd: '1' }, autoSuspendMin: 10, deleteAfterHours: 24 })).id;
  bridge.track(box, 'p1');
  outbox += `${JSON.stringify({ id: 'a', ts: Date.now(), kind: 'hook', body: { event: 'Stop' } })}\n${JSON.stringify({ id: 'b', ts: Date.now(), kind: 'hook', body: { event: 'Bad' } })}\n`;
  await bridge.tick();
  assert.deepEqual(calls, ['Stop', 'Stop', 'Stop', 'Bad'], 'two timeouts then success; the 500 is final');
});

test('a failure that repeats every tick is logged once per box per 10 minutes', () => {
  const h = harness();
  const lines: string[] = [];
  const orig = console.error;
  console.error = (...a: unknown[]) => void lines.push(a.join(' '));
  try {
    const log = (box: string) => h.bridge.logFailure(box, 'no Instabox credential for activity leases');
    for (let i = 0; i < 30; i++) log('box_a');
    log('box_b');
    assert.equal(lines.length, 2);
    h.advance(10 * 60_000 + 1);
    log('box_a');
    assert.equal(lines.length, 3);
  } finally {
    console.error = orig;
  }
});

const mkBox = (h: ReturnType<typeof harness>) => h.p.create({ name: 'b', snapshot: null, template: 't', vcpus: 2, memMib: 4096, env: {}, secrets: [], meta: { shephrd: '1' }, autoSuspendMin: 10, deleteAfterHours: 24 }).then((b) => b.id);
const PROBE = 'SHEPHRD_AGENT_';

test('a cloud agent that died mid-turn (no Stop) stops counting as working once its process is gone', async () => {
  const h = harness();
  const box = await mkBox(h);
  let alive = true;
  h.p.handlers.push({ match: PROBE, reply: () => ({ code: 0, stdout: alive ? 'SHEPHRD_AGENT_ALIVE\n' : 'SHEPHRD_AGENT_GONE\n', stderr: '' }) });
  h.bridge.track(box, 'p1');
  h.write({ id: 'a', ts: h.now, kind: 'hook', body: { event: 'PreToolUse' } });
  await h.bridge.tick();
  assert.equal(h.bridge.stateOf('p1'), 'working');
  h.advance(6 * 60_000);
  await h.bridge.tick();
  assert.equal(h.bridge.stateOf('p1'), 'working', 'quiet but its process is alive: a long tool call');
  alive = false;
  h.advance(61_000);
  await h.bridge.tick();
  assert.equal(h.bridge.stateOf('p1'), 'idle');
  assert.deepEqual(h.states.at(-1), { pane: 'p1', state: 'idle' });
  assert.ok(agentGone('p1'), 'and it is recorded as gone, so the Session shows dead');
  assert.equal(h.p.leases.size, 0, 'the lease no longer holds the box awake');
  h.bridge.markWorking('p1');
  assert.equal(agentGone('p1'), null, 'a Message sent to it (or a hook from it) says it is back');
});

test('a working box that is gone or paused with no live agent stops counting as working', async () => {
  for (const [state, want] of [['gone', 'unknown'], ['paused', 'idle'], ['stopped', 'idle']] as const) {
    const h = harness();
    const box = await mkBox(h);
    h.bridge.track(box, 'p1');
    h.advance(6 * 60_000);
    if (state === 'gone') h.p.boxes.delete(box);
    else h.p.boxes.get(box)!.state = state;
    await h.bridge.tick();
    assert.equal(h.bridge.stateOf('p1'), want, state);
    assert.equal(h.p.calls.filter((c) => c.op === 'exec' && String(c.args[1]).includes(PROBE)).length, 0, 'a paused box is not woken to ask');
  }
});

test('hooks keep the probe away, and a probe that cannot tell changes nothing', async () => {
  const h = harness();
  const box = await mkBox(h);
  h.p.handlers.push({ match: PROBE, reply: () => ({ code: 1, stdout: '', stderr: 'boom' }) });
  h.bridge.track(box, 'p1');
  h.advance(4 * 60_000);
  h.write({ id: 'a', ts: h.now, kind: 'hook', body: { event: 'PostToolUse' } });
  await h.bridge.tick();
  h.advance(4 * 60_000);
  await h.bridge.tick();
  assert.equal(h.p.calls.filter((c) => c.op === 'exec' && String(c.args[1]).includes(PROBE)).length, 0);
  h.advance(2 * 60_000);
  await h.bridge.tick();
  assert.equal(h.bridge.stateOf('p1'), 'working', 'exec failed: unknown, so unchanged');
});
