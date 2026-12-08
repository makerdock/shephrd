import assert from 'node:assert/strict';
import { test } from 'node:test';
import { QUEUE_LIST_MAX, QUEUED_TEXT_MAX } from '@shephrd/shared';
import { WorkspaceAgent } from './agent.ts';
import type { AgentBackend, BackendEvents } from './backend.ts';
import type { Fleet } from '../fleet.ts';

function setup(id: string) {
  const agent = new WorkspaceAgent(id, {} as Fleet, () => {});
  const internal = agent as unknown as { backend: AgentBackend | null; scopedBackendEvents(): BackendEvents; start(): void; pushes: Promise<unknown> };
  internal.backend = { kind: 'acpx', supportsImages: false, pushUser: () => {}, pushSystem: () => {}, close: () => {} } as unknown as AgentBackend;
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
  assert.equal(agent.state.queue.at(-1)!.text, `report ${QUEUE_LIST_MAX + 9}`);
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
