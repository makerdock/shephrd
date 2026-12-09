import assert from 'node:assert/strict';
import { afterEach, test } from 'node:test';
import { QUEUE_LIST_MAX, QUEUED_TEXT_MAX } from '@shephrd/shared';
import { WorkspaceAgent } from './agent.ts';
import type { AgentBackend, BackendEvents } from './backend.ts';
import type { Fleet } from '../fleet.ts';

const made: WorkspaceAgent[] = [];
// A turn end arms the agent's ten-minute idle timer: clear it, or the test process stays up until it fires.
afterEach(() => {
  for (const agent of made.splice(0)) clearTimeout((agent as unknown as { idleTimer: NodeJS.Timeout | null }).idleTimer ?? undefined);
});

function setup(id: string, kind: AgentBackend['kind'] = 'acpx') {
  const agent = new WorkspaceAgent(id, {} as Fleet, () => {});
  made.push(agent);
  const internal = agent as unknown as { backend: AgentBackend | null; scopedBackendEvents(): BackendEvents; start(): void; pushes: Promise<unknown> };
  internal.backend = { kind, supportsImages: false, pushUser: () => {}, pushSystem: () => {}, close: () => {} } as unknown as AgentBackend;
  return { agent, internal, events: internal.scopedBackendEvents() };
}

test('the queue lists each input in order and drops the oldest as turns end', async () => {
  const { agent, internal, events } = setup('queue-list-order');
  agent.send('first message');
  agent.report('Session "x" finished its turn.');
  agent.send('third');
  await internal.pushes;
  assert.equal(agent.state.queued, 3);
  assert.deepEqual(agent.state.queue.map((q) => [q.kind, q.text]), [['message', 'first message'], ['report', 'Session "x" finished its turn.'], ['message', 'third']]);
  events.turnEnded(null);
  assert.deepEqual(agent.state.queue.map((q) => q.text), ['Session "x" finished its turn.', 'third']);
  assert.equal(agent.state.queued, 2);
  events.turnEnded(null);
  events.turnEnded(null);
  events.turnEnded(null); // a stray end never goes negative
  assert.equal(agent.state.queued, 0);
  assert.deepEqual(agent.state.queue, []);
});

test('a long message is cut, a huge queue is capped (the count stays true), and secrets are redacted', async () => {
  const { agent, internal } = setup('queue-list-worst');
  agent.send('x'.repeat(QUEUED_TEXT_MAX * 5));
  for (let i = 0; i < QUEUE_LIST_MAX + 10; i++) agent.report(`report ${i}`);
  await internal.pushes;
  assert.equal(agent.state.queued, QUEUE_LIST_MAX + 11);
  assert.equal(agent.state.queue.length, QUEUE_LIST_MAX);
  assert.ok(agent.state.queue.every((q) => q.text.length <= QUEUED_TEXT_MAX));
  // The cap keeps the oldest (the head is the next to leave); the ones left out are the newest.
  assert.equal(agent.state.queue[0]!.text.length, QUEUED_TEXT_MAX);
  assert.equal(agent.state.queue.at(-1)!.text, `report ${QUEUE_LIST_MAX - 2}`);
  // A token-shaped string never reaches the list.
  const secret = 'gh' + 'p_' + 'a1B2'.repeat(9);
  agent.send(`use ${secret} for the clone`);
  await internal.pushes;
  const all = (agent as unknown as { queueAll: { text: string }[] }).queueAll;
  assert.ok(all.at(-1)!.text.startsWith('use '));
  assert.ok(!all.some((q) => q.text.includes(secret)));
});

test('turn ends past the cap remove the oldest input, and the hidden ones move into the list', () => {
  const { agent, events } = setup('queue-list-past-cap');
  const total = QUEUE_LIST_MAX + 10;
  for (let i = 1; i <= total; i++) agent.report(`report ${i}`);
  assert.equal(agent.state.queued, total);
  assert.deepEqual(agent.state.queue.map((q) => q.text), Array.from({ length: QUEUE_LIST_MAX }, (_, i) => `report ${i + 1}`));
  for (let ended = 1; ended <= total; ended++) {
    events.turnEnded(null);
    const left = total - ended;
    assert.equal(agent.state.queued, left);
    // Nothing that still waits is missing: the list is the oldest `left` (at most the cap), starting at the next one.
    assert.equal(agent.state.queue.length, Math.min(left, QUEUE_LIST_MAX));
    if (left) assert.equal(agent.state.queue[0]!.text, `report ${ended + 1}`);
    if (left) assert.equal(agent.state.queue.at(-1)!.text, `report ${Math.min(total, ended + QUEUE_LIST_MAX)}`);
  }
  assert.deepEqual(agent.state.queue, []);
});

test('on the SDK backend a message is listed ahead of the waiting reports, as it runs', async () => {
  const { agent, internal, events } = setup('queue-list-sdk-order', 'sdk');
  const texts = () => agent.state.queue.map((q) => q.text);
  agent.report('A');
  agent.report('B');
  agent.report('C');
  agent.send('M1');
  agent.send('M2');
  await internal.pushes;
  // A is taken as running; the messages (priority `next`) go before B and C (`later`), in the order they were sent.
  assert.deepEqual(texts(), ['A', 'M1', 'M2', 'B', 'C']);
  agent.report('D');
  assert.deepEqual(texts(), ['A', 'M1', 'M2', 'B', 'C', 'D']);
  events.turnEnded(null); // A
  assert.deepEqual(texts(), ['M1', 'M2', 'B', 'C', 'D']);
  events.turnEnded(null); // M1: the message leaves, not the report B that still waits
  assert.deepEqual(texts(), ['M2', 'B', 'C', 'D']);
  agent.send('M3');
  await internal.pushes;
  assert.deepEqual(texts(), ['M2', 'M3', 'B', 'C', 'D']);
  assert.equal(agent.state.queued, 5);
});

test('acpx delivers in arrival order, so a message stays behind the reports sent before it', async () => {
  const { agent, internal } = setup('queue-list-acpx-order');
  agent.report('A');
  agent.report('B');
  agent.send('M');
  await internal.pushes;
  assert.deepEqual(agent.state.queue.map((q) => q.text), ['A', 'B', 'M']);
});

test('a settings drain keeps exactly the inputs not handed over yet, wherever they sit in the list', async () => {
  const { agent, internal } = setup('queue-list-drain', 'sdk');
  const hold = internal as unknown as { configurationWait: Promise<void> | null; finishConfigurationDrain(): void; start(): void };
  agent.report('A');
  agent.report('B');
  agent.report('C');
  let release = () => {};
  hold.configurationWait = new Promise<void>((resolve) => { release = resolve; });
  hold.start = () => {};
  agent.send('held');
  assert.deepEqual(agent.state.queue.map((q) => q.text), ['A', 'held', 'B', 'C']);
  hold.finishConfigurationDrain();
  assert.deepEqual(agent.state.queue.map((q) => q.text), ['held']);
  assert.equal(agent.state.queued, 1);
  release();
  await internal.pushes;
});

test('a message that never reaches the inbox leaves the list too', async () => {
  const { agent, internal } = setup('queue-list-fail');
  internal.backend = { kind: 'acpx', supportsImages: false, pushUser: () => { throw new Error('boom'); }, pushSystem: () => {}, close: () => {} } as unknown as AgentBackend;
  agent.send('lost', () => {});
  agent.report('kept');
  await internal.pushes;
  assert.deepEqual(agent.state.queue.map((q) => q.text), ['kept']);
  assert.equal(agent.state.queued, 1);
});
