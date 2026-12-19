import assert from 'node:assert/strict';
import { test } from 'node:test';
import type { SlotAgent } from '@shephrd/shared';
import { LocalSlotQueue, RESERVE_MS, defaultLimit, type QueueRecord } from './slots.ts';

const GB = 1024 ** 3;
const agent = (n: number): SlotAgent => ({ paneId: `p${n}`, name: `a${n}`, workspaceId: 'w1', source: 'shephrd' });

function rig(limit: number | null = 3, store: { recs: QueueRecord[] } = { recs: [] }, cloudOn = false) {
  const agents: SlotAgent[] = [];
  let t = 1_000_000;
  const q = new LocalSlotQueue({
    agents: () => agents,
    limit: () => limit,
    defaultLimit: () => 3,
    now: () => t,
    cloudOn: () => cloudOn,
    store: { read: () => JSON.parse(JSON.stringify(store.recs)), write: (r) => void (store.recs = JSON.parse(JSON.stringify(r))) },
  });
  /** A start that "opens" an agent, the way herdr would show one. */
  const launch = (label: string) => ({
    what: { kind: 'session' as const, label, workspaceId: 'w1', payload: { label }, callerPaneId: null },
    start: async () => {
      agents.push(agent(agents.length + 1));
      return `started ${label}`;
    },
  });
  return { q, agents, store, tick: (ms: number) => void (t += ms) };
}

test('default limit: min(cores - 1, memory / 1.2 GB), so 3 on 4 cores / 7.7 GB', () => {
  assert.equal(defaultLimit(4, 7.7 * GB), 3);
  assert.equal(defaultLimit(16, 7.7 * GB), 6);
  assert.equal(defaultLimit(2, 64 * GB), 1);
  assert.equal(defaultLimit(1, GB), 1);
});

test('the 4th local start queues with a limit of 3, and starts by itself when one closes', async () => {
  const { q, agents, tick } = rig(3);
  const results = [];
  for (const l of ['a', 'b', 'c', 'd']) results.push(await q.admit({ ...launch(q, agents, l) }));
  assert.deepEqual(results.slice(0, 3).map((r) => r.queued), [false, false, false]);
  const d = results[3]!;
  assert.equal(d.queued, true);
  assert.equal((d as { position: number }).position, 1);
  assert.match((d as { reason: string }).reason, /3 of 3 local agents/);
  assert.equal(q.snapshot().queue.length, 1);
  assert.equal(agents.length, 3);

  // Still full: nothing starts.
  tick(RESERVE_MS + 1);
  await q.kick();
  assert.equal(agents.length, 3);

  agents.pop(); // one agent closes
  await q.kick();
  assert.equal(agents.length, 3);
  assert.equal(q.snapshot().queue.length, 0);
});

// Helper kept next to the tests: the same launch shape as `rig().launch`, bound to a given agent list.
function launch(q: LocalSlotQueue, agents: SlotAgent[], label: string) {
  return {
    what: { kind: 'session' as const, label, workspaceId: 'w1', payload: { label }, callerPaneId: null },
    start: async () => {
      agents.push(agent(agents.length + 100));
      return `started ${label}`;
    },
    onStart: (_r: string | null, _e: Error | null) => {},
  };
}

test('FIFO: later launches wait behind earlier queued ones even when a slot is free', async () => {
  const { q, agents, tick } = rig(1);
  await q.admit(launch(q, agents, 'a'));
  const order: string[] = [];
  const mk = (l: string) => ({ ...launch(q, agents, l), onStart: () => void order.push(l) });
  await q.admit(mk('b'));
  await q.admit(mk('c'));
  tick(RESERVE_MS + 1);
  agents.length = 0;
  const late = await q.admit(launch(q, agents, 'late'));
  assert.equal(late.queued, true, 'does not jump the queue');
  assert.equal((late as { position: number }).position, 3);
  await q.kick();
  assert.deepEqual(order, ['b']); // one slot: only the oldest starts
});

test('the queue survives a restart: a new instance restores it and starts it when a slot frees', async () => {
  const store = { recs: [] as QueueRecord[] };
  const first = rig(1, store);
  await first.q.admit(launch(first.q, first.agents, 'running'));
  const queued = await first.q.admit(launch(first.q, first.agents, 'waits'));
  assert.equal(queued.queued, true);
  assert.equal(store.recs.length, 1);
  assert.equal(store.recs[0]!.label, 'waits');

  // "Restart": a fresh queue over the same store, with the one agent still running.
  const second = rig(1, store);
  second.agents.push(agent(1));
  const started: string[] = [];
  second.q.register('session', { start: async (rec) => void started.push(rec.label), notify: () => {} });
  assert.equal(second.q.restore(), 1);
  assert.equal(second.q.snapshot().queue[0]!.label, 'waits');
  await second.q.kick();
  assert.deepEqual(started, [], 'full: stays queued');
  second.agents.length = 0;
  await second.q.kick();
  assert.deepEqual(started, ['waits']);
  assert.equal(store.recs.length, 0);
});

test('a cloud-capable request goes to the cloud instead of queueing; an explicit local one queues', async () => {
  const { q, agents } = rig(1, undefined, true);
  await q.admit(launch(q, agents, 'a'));
  const routed = await q.admit({ ...launch(q, agents, 'b'), cloud: async () => 'box-1' });
  assert.equal(routed.queued, false);
  assert.equal((routed as { routed?: string }).routed, 'cloud');
  assert.equal((routed as { result: string }).result, 'box-1');
  assert.equal(q.snapshot().queue.length, 0);
  // The cloud refused (caps): it queues.
  const refused = await q.admit({ ...launch(q, agents, 'c'), cloud: async () => Promise.reject(new Error('caps')) });
  assert.equal(refused.queued, true);
  // explicit runner:'local' passes no cloud route
  const local = await q.admit({ ...launch(q, agents, 'd'), what: { ...launch(q, agents, 'd').what, explicitLocal: true } });
  assert.equal(local.queued, true);
  assert.equal(q.snapshot().queue.at(-1)!.explicitLocal, true);
});

test('cancel and move-to-cloud act on the queue', async () => {
  const { q, agents } = rig(1, undefined, true);
  q.register('session', { start: async () => 'x', notify: () => {}, toCloud: async (r) => `cloud:${r.label}` });
  await q.admit(launch(q, agents, 'a'));
  const done: Array<string | null> = [];
  const moved: string[] = [];
  q.onMove = (rec, out, err) => void moved.push(err ? `err:${err.message}` : `${rec.label}:${String(out)}`);
  await q.admit({ ...launch(q, agents, 'b'), onStart: (r) => void done.push(r) });
  await q.admit({ ...launch(q, agents, 'c'), onStart: (_r, e) => void done.push(e?.message ?? null) });
  assert.equal(q.snapshot().queue[0]!.canMoveToCloud, true);
  const id = q.snapshot().queue[0]!.id;
  assert.deepEqual(q.moveToCloud(id), { accepted: true, id });
  await new Promise((r) => setImmediate(r));
  assert.deepEqual(moved, ['b:cloud:b']);
  assert.equal(q.cancel(q.snapshot().queue[0]!.id), true);
  assert.equal(q.snapshot().queue.length, 0);
  assert.deepEqual(done, ['cancelled by the user']);
  assert.equal(q.cancel('nope'), false);
});

test('the context line names the limit and the queue', async () => {
  const { q, agents } = rig(1);
  await q.admit(launch(q, agents, 'a'));
  await q.admit(launch(q, agents, 'Share links'));
  const line = q.contextLine();
  assert.match(line, /1 of 1 slots used, 1 queued/);
  assert.match(line, /#1 session "Share links"/);
});

function gated() {
  const { q, agents } = rig(1, undefined, true);
  let release!: (v: string | Error) => void;
  let starts = 0;
  q.register('session', {
    start: async () => 'local',
    notify: () => {},
    toCloud: (r) => {
      starts++;
      return new Promise((res, rej) => { release = (v) => (v instanceof Error ? rej(v) : res(`cloud:${r.label}`)); });
    },
  });
  const moved: string[] = [];
  q.onMove = (_rec, out, err) => void moved.push(err ? `err:${err.message}` : String(out));
  return { q, agents, moved, release: (v: string | Error = 'ok') => release(v), starts: () => starts };
}

test('move-to-cloud returns before the box exists, and a second call for the same id starts nothing', async () => {
  const { q, agents, moved, release, starts } = gated();
  await q.admit(launch(q, agents, 'a'));
  await q.admit(launch(q, agents, 'b'));
  const id = q.snapshot().queue[0]!.id;
  assert.deepEqual(q.moveToCloud(id), { accepted: true, id });
  assert.throws(() => q.moveToCloud(id), /already being moved/);
  assert.equal(starts(), 1, 'two calls start one Session');
  assert.equal(q.snapshot().queue[0]!.moving, true);
  assert.equal(q.snapshot().queue[0]!.canMoveToCloud, false);
  assert.equal(q.cancel(id), false, 'a claimed launch cannot be cancelled under the move');
  agents.length = 0; // a slot frees: kick must not start the claimed launch locally
  await q.kick();
  assert.equal(q.snapshot().queue.length, 1);
  release();
  await new Promise((r) => setImmediate(r));
  assert.equal(q.snapshot().queue.length, 0);
  assert.deepEqual(moved, ['cloud:b']);
});

test('a failed move puts the launch back, says why, and lets it start locally', async () => {
  const { q, agents, moved, release } = gated();
  await q.admit(launch(q, agents, 'a'));
  await q.admit(launch(q, agents, 'b'));
  const id = q.snapshot().queue[0]!.id;
  q.moveToCloud(id);
  release(new Error('no box available'));
  await new Promise((r) => setImmediate(r));
  assert.deepEqual(moved, ['err:no box available']);
  assert.equal(q.snapshot().queue.length, 1);
  assert.equal(q.snapshot().queue[0]!.moving, undefined);
  assert.equal(q.snapshot().queue[0]!.canMoveToCloud, true);
});

test('a move report that throws never escapes', async () => {
  const { q, agents, release } = gated();
  q.onMove = () => { throw new Error('report broke'); };
  await q.admit(launch(q, agents, 'a'));
  await q.admit(launch(q, agents, 'b'));
  q.moveToCloud(q.snapshot().queue[0]!.id);
  release();
  await new Promise((r) => setImmediate(r));
  assert.equal(q.snapshot().queue.length, 0);
});

test('moving an id that is not queued is refused', () => {
  const { q } = gated();
  assert.throws(() => q.moveToCloud('nope'), /no longer queued/);
});

test('a pinned-local item is never moved to the cloud without an explicit override', async () => {
  const { q, agents } = rig(1, undefined, true);
  q.register('session', { start: async () => 'x', notify: () => {}, toCloud: async (r) => `cloud:${r.label}` });
  await q.admit(launch(q, agents, 'a'));
  const pinned = launch(q, agents, 'secret job');
  await q.admit({ ...pinned, what: { ...pinned.what, explicitLocal: true, localOnly: { code: 'local-only-secret', reason: 'needs the Vercel token on the Mac' } } });
  const item = q.snapshot().queue[0]!;
  assert.equal(item.canMoveToCloud, false);
  assert.equal(item.canOverrideToCloud, true);
  assert.deepEqual(item.localOnly, { code: 'local-only-secret', reason: 'needs the Vercel token on the Mac' });
  assert.match(q.contextLine(), /local only: needs the Vercel token on the Mac; do not move/);
  assert.doesNotMatch(q.contextLine(), /can move to cloud/);
  assert.throws(() => q.moveToCloud(item.id), /pinned to this machine/);
  assert.throws(() => q.moveToCloud(item.id, { override: false }), /pinned/);
  assert.equal(q.snapshot().queue.length, 1);
  assert.deepEqual(q.moveToCloud(item.id, { override: true }), { accepted: true, id: item.id });
});

test('a restored pinned record without localOnly stays pinned', async () => {
  const store = { recs: [] as QueueRecord[] };
  const a = rig(1, store, true);
  await a.q.admit(launch(a.q, a.agents, 'a'));
  const l = launch(a.q, a.agents, 'old');
  await a.q.admit({ ...l, what: { ...l.what, explicitLocal: true } });
  const b = rig(1, store, true);
  b.q.register('session', { start: async () => 'x', notify: () => {}, toCloud: async () => 'c' });
  b.q.restore();
  assert.throws(() => b.q.moveToCloud(b.q.snapshot().queue[0]!.id), /pinned/);
});

test('released agents do not hold a slot, so a queued item starts while their panes stay open', async () => {
  const { q, agents } = rig(3);
  const mk = (n: number, counted?: boolean): SlotAgent => ({ ...agent(n), ...(counted === undefined ? {} : { counted }) });
  agents.push(mk(1, true), mk(2, true), mk(3, true), mk(4, false), mk(5, false));
  assert.equal(q.used(), 3);
  const queued = await q.admit(launch(q, agents, 'waiting'));
  assert.equal(queued.queued, true);
  agents.splice(0, 1); // one working agent finishes and closes
  await q.kick();
  assert.equal(q.snapshot().queue.length, 0);
  assert.equal(agents.length, 5, 'released panes were not closed');
});

test('admit never routes an explicitLocal launch to the cloud, even when a cloud route is passed', async () => {
  const { q, agents } = rig(1, undefined, true);
  await q.admit(launch(q, agents, 'a'));
  let cloudCalls = 0;
  const l = launch(q, agents, 'pinned');
  const out = await q.admit({ ...l, what: { ...l.what, explicitLocal: true }, cloud: async () => (cloudCalls++, 'box') });
  assert.equal(out.queued, true);
  assert.equal(cloudCalls, 0);
});
