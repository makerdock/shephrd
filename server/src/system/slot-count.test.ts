import assert from 'node:assert/strict';
import { test } from 'node:test';
import { BLOCKED_MS, GRACE_MS, classifyAgents, type SlotInput, type SlotTracker } from './slot-count.ts';
import { LocalSlotQueue } from './slots.ts';

const a = (paneId: string, status: string, ideas = false): SlotInput => ({ paneId, name: paneId, workspaceId: 'w', source: 'shephrd', status, ideas });
const counted = (out: ReturnType<typeof classifyAgents>) => out.filter((x) => x.counted).map((x) => x.paneId);

test('working and unknown always count, however long', () => {
  const t: SlotTracker = new Map();
  const ins = [a('p1', 'working'), a('p2', 'unknown'), a('p3', 'working', true)];
  classifyAgents(ins, t, 0);
  assert.deepEqual(counted(classifyAgents(ins, t, 10 * 60 * 60_000)), ['p1', 'p2', 'p3']);
});

test('done and idle count for the grace period, then are released with a reason', () => {
  const t: SlotTracker = new Map();
  const ins = [a('p1', 'done'), a('p2', 'idle')];
  classifyAgents(ins, t, 0);
  assert.deepEqual(counted(classifyAgents(ins, t, GRACE_MS - 1)), ['p1', 'p2']);
  const out = classifyAgents(ins, t, GRACE_MS);
  assert.deepEqual(counted(out), []);
  assert.match(out[0]!.released!, /released \(done > 5 min\)/);
});

test('blocked counts for 30 minutes, an Ideas pane only for the grace period', () => {
  const t: SlotTracker = new Map();
  const ins = [a('p1', 'blocked'), a('p2', 'blocked', true)];
  classifyAgents(ins, t, 0);
  assert.deepEqual(counted(classifyAgents(ins, t, GRACE_MS + 1)), ['p1']);
  const out = classifyAgents(ins, t, BLOCKED_MS);
  assert.deepEqual(counted(out), []);
  assert.equal(out[0]!.released, 'released (blocked > 30 min)');
});

test('working again resets the window; a vanished pane is forgotten', () => {
  const t: SlotTracker = new Map();
  classifyAgents([a('p1', 'done')], t, 0);
  classifyAgents([a('p1', 'working')], t, GRACE_MS);
  assert.deepEqual(counted(classifyAgents([a('p1', 'done')], t, GRACE_MS + 1000)), ['p1']);
  classifyAgents([], t, 0);
  assert.equal(t.size, 0);
});

test("today's state: 5 agents over a limit of 3 count at most 1, and the queue drains", async () => {
  const t: SlotTracker = new Map();
  let now = 0;
  const live = [a('w3:pB', 'done'), a('wG:p5', 'done', true), a('wG:p6', 'done', true), a('wG:p7', 'blocked', true), a('w1:p1', 'working')];
  classifyAgents(live, t, now);
  now = 26 * 60 * 60_000; // over a day later
  const q = new LocalSlotQueue({
    agents: () => classifyAgents(live, t, now),
    limit: () => 3,
    defaultLimit: () => 3,
    now: () => now,
  });
  assert.equal(q.used(), 1, 'only the working agent counts');
  let started = 0;
  const r = await q.admit({ what: { kind: 'session', label: 'Temp admin', workspaceId: 'w', payload: {}, callerPaneId: null, explicitLocal: true }, start: async () => void started++ });
  assert.equal(r.queued, false);
  assert.equal(started, 1);
  // the working agent is never freed: it still counts, and no pane is dropped from the list
  assert.equal(q.snapshot().agents.length, 5);
  assert.equal(q.snapshot().agents.find((x) => x.paneId === 'w1:p1')!.counted, true);
});
