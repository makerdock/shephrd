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

type Reply = { requestId: string; text: string; error: string | null };
function eve(id: string) {
  const s = setup(id, 'eve');
  const pushed: { text: string; id: string }[] = [];
  s.internal.backend = {
    kind: 'eve', supportsImages: false, close: () => {}, interrupt: async () => {},
    pushUser: (text: string, inputId: string) => pushed.push({ text, id: inputId }),
    pushSystem: (text: string, inputId: string) => pushed.push({ text, id: inputId }),
  } as unknown as AgentBackend;
  const replies: Reply[] = [];
  s.agent.onSupervisorReply = ({ requestId, text, error }) => void replies.push({ requestId, text, error });
  return {
    ...s, pushed, replies,
    idOf: (text: string) => pushed.find((p) => p.text.includes(text))!.id,
    listed: () => s.agent.state.queue.map((q) => [q.text.split('\n')[0], q.joined ?? false]),
  };
}
const tick = () => new Promise((r) => setTimeout(r, 5));

test('eve: a steered message settles with the turn it joined, and a Supervisor instruction keeps its place and gets its own reply', async () => {
  const { agent, internal, events, replies, idOf, listed } = eve('queue-eve-steer');
  agent.send('A');
  await internal.pushes;
  agent.instruct('S', 'req-1');
  agent.send('B');
  await internal.pushes;
  events.inputJoined!(idOf('B'), true);
  assert.deepEqual(listed(), [['A', false], ['B', true], ['S', false]], 'B runs with A, ahead of S');
  assert.equal(agent.state.queued, 3);
  events.turnEnded(null, { id: idOf('A'), reply: 'answer to A and B' });
  events.turnEnded(null, { id: idOf('B'), reply: 'answer to A and B' });
  await tick();
  assert.deepEqual(listed(), [['S', false]], 'S has not run');
  assert.equal(agent.state.queued, 1);
  assert.equal(agent.state.status, 'working', 'S is still owed its turn');
  assert.deepEqual(replies, [], 'the Supervisor hears nothing before S has run');
  events.turnEnded(null, { id: idOf('S\n'), reply: 'S is done' });
  await tick();
  assert.deepEqual(replies, [{ requestId: 'req-1', text: 'S is done', error: null }]);
  assert.equal(agent.state.queued, 0);
  assert.equal(agent.state.status, 'idle');
});

test('eve: inputs that settle out of order each take out their own entry, and an unknown one nothing', async () => {
  const { agent, events, idOf, listed, replies } = eve('queue-eve-order');
  agent.instruct('S1', 'r1');
  agent.instruct('S2', 'r2');
  agent.report('R');
  events.turnEnded(null, { id: idOf('R'), reply: null });
  events.turnEnded(null, { id: idOf('S2'), reply: null });
  events.turnEnded(null, { id: idOf('S2'), reply: null }); // twice: never counts another input down
  events.turnEnded(null, { id: 'q999' });
  await tick();
  assert.deepEqual(listed(), [['S1', false]]);
  assert.equal(agent.state.queued, 1);
  assert.deepEqual(replies, [{ requestId: 'r2', text: '', error: null }]);
  assert.equal(agent.state.status, 'working');
  events.turnEnded('boom', { id: idOf('S1') });
  await tick();
  assert.deepEqual(replies[1], { requestId: 'r1', text: '', error: 'boom' });
  assert.equal(agent.state.status, 'idle');
});

test('eve: a message that turns out to begin its own turn loses the label', async () => {
  const { agent, internal, events, idOf, listed } = eve('queue-eve-label');
  agent.send('A');
  agent.send('B');
  await internal.pushes;
  events.inputJoined!(idOf('B'), true);
  assert.deepEqual(listed(), [['A', false], ['B', true]]);
  events.inputJoined!(idOf('B'), false);
  assert.deepEqual(listed(), [['A', false], ['B', false]]);
  assert.ok(!('joined' in agent.state.queue[1]!), 'absent on the wire, not false');
});

test('a backend that dies mid-way takes its inputs with it: no ghost entries, no endless working, the Supervisor is told', async () => {
  const { agent, internal, events, idOf, listed, replies } = eve('queue-eve-dies');
  agent.send('A');
  await internal.pushes;
  agent.instruct('S', 'req-1');
  const late = idOf('A');
  events.failed(new Error('eve exited (SIGKILL)'));
  assert.equal(agent.state.status, 'error');
  assert.equal(agent.state.queued, 0);
  assert.deepEqual(listed(), []);
  // What the dying deliveries still report changes nothing.
  events.turnActivity();
  events.turnEnded('fetch failed', { id: late });
  assert.equal(agent.state.status, 'error');
  assert.equal(agent.state.error, 'eve exited (SIGKILL)');
  await tick();
  assert.deepEqual(replies, [{ requestId: 'req-1', text: '', error: 'eve exited (SIGKILL)' }]);
});

test('a failure keeps the message still being prepared: it starts the next backend', async () => {
  const { agent, internal, events, pushed, listed } = eve('queue-eve-unsent');
  agent.report('R');
  let revived = 0;
  internal.start = () => {
    revived++;
    internal.backend = { kind: 'eve', supportsImages: false, close: () => {}, pushUser: (text: string, id: string) => pushed.push({ text, id }), pushSystem: () => {} } as unknown as AgentBackend;
  };
  agent.send('M'); // on the pushes chain, not handed over yet
  events.failed(new Error('gone'));
  assert.deepEqual(listed(), [['M', false]]);
  await internal.pushes;
  assert.equal(revived, 1);
  assert.equal(agent.state.queued, 1);
  assert.equal(pushed.at(-1)!.text, 'M');
  // Handed over now: the next failure takes it too.
  events.failed(new Error('gone again'));
  assert.equal(agent.state.queued, 0);
});

test('a closed backend keeps only the inputs it still settles; the rest are dropped and the last one ends the working', async () => {
  const { agent, internal, events, idOf, listed, replies } = eve('queue-eve-close');
  agent.instruct('S1', 'r1');
  agent.instruct('S2', 'r2');
  await internal.pushes;
  events.processEnded([idOf('S1')]);
  assert.deepEqual(listed(), [['S1', false]]);
  assert.equal(agent.state.status, 'working');
  await tick();
  assert.deepEqual(replies, [{ requestId: 'r2', text: '', error: 'The Workspace agent stopped before it got to this.' }]);
  events.turnEnded(null, { id: idOf('S1'), reply: 'done' });
  await tick();
  assert.deepEqual(replies[1], { requestId: 'r1', text: 'done', error: null });
  assert.notEqual(agent.state.status, 'working');
});

test('an approval keeps the agent waiting while inputs are owed', async () => {
  const { agent, events, idOf } = eve('queue-eve-waiting');
  agent.report('R1');
  agent.report('R2');
  const asked = (agent as unknown as { ask(q: string, d: null, o: { key: string; label: string; description: null }[]): Promise<string> }).ask('ok?', null, [{ key: 'yes', label: 'Yes', description: null }]);
  events.turnEnded(null, { id: idOf('R1') });
  assert.equal(agent.state.status, 'waiting');
  agent.answer(agent.state.approval!.id, 'yes');
  assert.equal(await asked, 'yes');
  assert.equal(agent.state.status, 'working');
  events.turnEnded(null, { id: idOf('R2') });
  assert.equal(agent.state.status, 'idle');
});

test('eve: new settings wait until every input has settled', async () => {
  const { agent, internal, events, idOf } = eve('queue-eve-reconfigure');
  agent.send('A');
  agent.send('B');
  await internal.pushes;
  agent.reconfigure();
  events.turnEnded(null, { id: idOf('B') });
  assert.ok(internal.backend, 'A still runs');
  events.turnEnded(null, { id: idOf('A') });
  assert.equal(internal.backend, null);
  assert.notEqual(agent.state.status, 'working');
});

test('a message that could not be handed over does not leave the agent working', async () => {
  const { agent, internal } = setup('queue-push-fails');
  internal.backend = { kind: 'acpx', supportsImages: false, pushUser: () => { throw new Error('boom'); }, pushSystem: () => {}, close: () => {} } as unknown as AgentBackend;
  agent.send('lost');
  await internal.pushes;
  assert.equal(agent.state.status, 'idle');
  assert.equal(agent.state.error, 'boom');
});

test('the SDK names no input: the oldest entry goes and the agent reads idle between turns, as before', async () => {
  const { agent, internal, events } = setup('queue-sdk-fallback', 'sdk');
  agent.send('A');
  await internal.pushes;
  agent.report('B');
  events.turnEnded(null);
  assert.deepEqual(agent.state.queue.map((q) => q.text), ['B']);
  assert.equal(agent.state.status, 'idle', 'its count can stay too high, so it never holds the agent at working');
  events.turnActivity();
  assert.equal(agent.state.status, 'working');
  events.processEnded();
  assert.equal(agent.state.queued, 0, 'one result had covered both');
});

test('an approval answered after its turn ended, or after its backend died, does not set the agent working again', async () => {
  const opts = [{ key: 'yes', label: 'Yes', description: null }];
  const { agent, events, idOf } = eve('queue-eve-late-answer');
  const ask = () => (agent as unknown as { ask(q: string, d: null, o: typeof opts): Promise<string> }).ask('ok?', null, opts);
  agent.report('R');
  void ask();
  events.turnEnded(null, { id: idOf('R') }); // interrupted while the question was up
  assert.equal(agent.state.status, 'waiting');
  agent.answer(agent.state.approval!.id, 'yes');
  assert.equal(agent.state.status, 'idle');

  agent.report('R2');
  void ask();
  events.failed(new Error('eve exited'));
  agent.answer(agent.state.approval!.id, 'yes');
  assert.equal(agent.state.status, 'error');
});

test('an SDK that ends cleanly answers the Supervisor instruction it folded into another turn', async () => {
  const { agent, internal, events } = setup('queue-sdk-folded', 'sdk');
  const replies: Reply[] = [];
  agent.onSupervisorReply = ({ requestId, text, error }) => void replies.push({ requestId, text, error });
  (agent as unknown as { finalText(since: number): Promise<string> }).finalText = async () => 'did both';
  agent.report('R');
  agent.instruct('S', 'req-1');
  events.turnEnded(null); // one result for both
  events.processEnded();
  await tick();
  assert.deepEqual(replies, [{ requestId: 'req-1', text: 'did both', error: null }]);
  assert.equal(internal.backend, null);
  assert.equal(agent.state.queued, 0);
});

test('an instruction the agent cannot start for is answered, after `instruct` returned, and does not leave it starting', async () => {
  const { agent, internal } = setup('queue-start-throws');
  const replies: Reply[] = [];
  agent.onSupervisorReply = ({ requestId, text, error }) => void replies.push({ requestId, text, error });
  internal.backend = null;
  internal.start = () => {
    agent.state.status = 'starting';
    throw new Error('disk full');
  };
  agent.instruct('S', 'req-1');
  assert.deepEqual(replies, [], 'the caller has not noted the instruction yet');
  assert.equal(agent.state.status, 'error');
  await tick();
  assert.deepEqual(replies, [{ requestId: 'req-1', text: '', error: 'disk full' }]);
  assert.equal(agent.state.queued, 0);
});
