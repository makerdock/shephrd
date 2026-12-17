import assert from 'node:assert/strict';
import { afterEach, test } from 'node:test';
import { WorkspaceAgent } from './agent.ts';
import type { BackendEvents } from './backend.ts';
import { SdkBackend, type SdkBackendOptions } from './sdk-backend.ts';
import type { Fleet } from '../fleet.ts';

// The SDK can fold inputs into one turn or one result, so a result names the inputs it covers (`user_message_uuids`) and the
// SDK's `session_state_changed: idle` backstops what no result named. These drive the real `SdkBackend.consume` with a fake
// SDK stream, wired to a real `WorkspaceAgent`, and read the state the wire carries (`queued`, `queue`, `status`).

const made: WorkspaceAgent[] = [];
afterEach(() => {
  for (const agent of made.splice(0)) clearTimeout((agent as unknown as { idleTimer: NodeJS.Timeout | null }).idleTimer ?? undefined);
});

type Stream = AsyncGenerator<Record<string, unknown>>;
type Internal = { backend: unknown; pushes: Promise<unknown>; scopedBackendEvents(): BackendEvents };

function rig(id: string) {
  const agent = new WorkspaceAgent(id, {} as Fleet, () => {});
  made.push(agent);
  const internal = agent as unknown as Internal;
  const pushed: { uuid?: string; text: string }[] = [];
  const sdk = new SdkBackend({} as SdkBackendOptions, internal.scopedBackendEvents());
  (sdk as unknown as { inbox: unknown }).inbox = { push: (m: { uuid?: string; message: { content: string } }) => pushed.push({ uuid: m.uuid, text: String(m.message.content) }), close: () => {} };
  internal.backend = sdk;
  const consume = (frames: Record<string, unknown>[]) => {
    // The stream stays open after its frames (a process that ended would settle everything by `processEnded`).
    async function* gen(): Stream { for (const f of frames) yield f; await new Promise(() => {}); }
    void (sdk as unknown as { consume(q: Stream): Promise<void> }).consume(gen());
    return new Promise<void>((r) => setImmediate(r));
  };
  return { agent, internal, sdk, pushed, consume };
}

const result = (uuids?: string[]) => ({ type: 'result', subtype: 'success', ...(uuids ? { user_message_uuids: uuids } : {}) });
const state = (s: string) => ({ type: 'system', subtype: 'session_state_changed', state: s });

test('an input folded into a turn mid-way leaves the queue when the result names it', async () => {
  const { agent, internal, pushed, consume } = rig('drain-fold');
  agent.send('question');
  agent.report('Session "a" finished.');
  agent.report('Session "b" finished.');
  await internal.pushes;
  assert.equal(agent.state.queued, 3);
  assert.equal(pushed.length, 3);
  assert.ok(pushed.every((p) => p.uuid), 'every input is pushed with a client uuid');
  // One result covers all three (two reports folded into the question's turn).
  await consume([{ type: 'assistant' }, result(pushed.map((p) => p.uuid!))]);
  assert.equal(agent.state.queued, 0);
  assert.deepEqual(agent.state.queue, []);
  assert.equal(agent.state.status, 'idle');
});

test('a result that names one of several inputs removes that one, not the head', async () => {
  const { agent, internal, pushed, consume } = rig('drain-named');
  agent.send('A');
  agent.report('B');
  agent.report('C');
  await internal.pushes;
  await consume([result([pushed.find((p) => p.text.includes('B'))!.uuid!])]);
  assert.deepEqual(agent.state.queue.map((q) => q.text), ['A', 'C']);
  assert.equal(agent.state.queued, 2);
});

test('the SDK going idle drains an input no result named, and the status returns to idle', async () => {
  const { agent, internal, pushed, consume } = rig('drain-idle');
  agent.send('A');
  agent.report('B');
  await internal.pushes;
  for (const p of pushed) (internal.backend as unknown as { held: Map<string, { at: number }> }).held.get(p.uuid!)!.at = Date.now() - 10_000;
  agent.report('C'); // still being read: inside the grace, kept
  await internal.pushes;
  await consume([state('running'), { type: 'assistant' }, result([pushed.find((p) => p.text.includes('A'))!.uuid!]), state('idle')]);
  assert.equal(agent.state.queued, 1, 'B is drained by the idle signal; C was pushed a moment ago and stays');
  assert.deepEqual(agent.state.queue.map((q) => q.text), ['C']);
  assert.equal(agent.state.status, 'working');
});

test('an idle SDK with everything older than the grace leaves the agent idle with an empty queue', async () => {
  const { agent, internal, pushed, consume } = rig('drain-idle-all');
  agent.report('only a report');
  await internal.pushes;
  assert.equal(agent.state.status, 'working', 'a report handed over is work, not "Starting…"');
  (internal.backend as unknown as { held: Map<string, { at: number }> }).held.get(pushed[0]!.uuid!)!.at = 0;
  await consume([state('idle')]);
  assert.equal(agent.state.queued, 0);
  assert.equal(agent.state.status, 'idle');
});

test('an SDK that names no uuids falls back to the oldest input, as before', async () => {
  const { agent, internal, consume } = rig('drain-legacy');
  agent.send('A');
  agent.report('B');
  await internal.pushes;
  await consume([result()]);
  assert.deepEqual(agent.state.queue.map((q) => q.text), ['B']);
});

test('a start that only a report began does not stay on "starting"', async () => {
  const agent = new WorkspaceAgent('drain-starting', {} as Fleet, () => {});
  made.push(agent);
  (agent as unknown as { state: { status: string } }).state.status = 'starting';
  const internal = agent as unknown as Internal;
  internal.backend = { kind: 'sdk', supportsImages: false, pushUser: () => {}, pushSystem: () => {}, close: () => {} };
  agent.report('Session "x" finished.');
  assert.equal(agent.state.status, 'working');
});

test('idle with inputs still counted for ten minutes (a drift) clears them so the agent can shut down', async () => {
  const { agent, internal } = rig('drain-selfheal');
  agent.send('A');
  agent.report('B');
  await internal.pushes;
  const a = agent as unknown as { set(p: object): void; armIdle(): void; idleTimer: NodeJS.Timeout | null; stop(): void };
  a.set({ status: 'idle' });
  let stopped = false;
  a.stop = () => { stopped = true; };
  const real = global.setTimeout;
  let fire: (() => void) | null = null;
  global.setTimeout = ((fn: () => void) => { fire = fn; return { unref() {}, ref() {} } as unknown as NodeJS.Timeout; }) as typeof setTimeout;
  try { a.armIdle(); } finally { global.setTimeout = real; }
  fire!();
  assert.equal(agent.state.queued, 0);
  assert.deepEqual(agent.state.queue, []);
  assert.equal(stopped, true);
});

test('a Supervisor instruction folded into another turn is answered when its own uuid is named, not at the first result', async () => {
  const { agent, internal, pushed, consume } = rig('drain-origin');
  const replies: string[] = [];
  agent.onSupervisorReply = (r) => void replies.push(r.requestId);
  agent.send('A');
  agent.instruct('do the thing', 'req-1');
  await internal.pushes;
  await consume([result([pushed.find((p) => p.text.includes('A'))!.uuid!])]);
  assert.deepEqual(replies, [], 'the first result covered A only');
  assert.equal(agent.state.queued, 1);
});

test('hasQueuedMessage checks that very message, not the count', async () => {
  const { agent, internal } = rig('drain-has');
  agent.report('a stuck report');
  await internal.pushes;
  assert.equal(agent.state.queued, 1);
  assert.equal(agent.hasQueuedMessage('never arrived'), false);
  agent.send('arrived');
  await internal.pushes;
  assert.equal(agent.hasQueuedMessage('arrived'), true);
});
