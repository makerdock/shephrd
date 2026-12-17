import assert from 'node:assert/strict';
import { test } from 'node:test';
import { IdleGate, type IdleSignals, busyReasons } from './idle.ts';

const quiet = (over: Partial<IdleSignals> = {}): IdleSignals => ({
  fleetKnown: () => true,
  agents: () => [{ name: 'a', status: 'idle' }, { name: 'b', status: 'done' }],
  workspaceAgents: () => [{ workspaceId: 'w1', status: 'idle', queued: 0, approval: false }],
  runsInFlight: () => 0,
  cloudLinks: () => [],
  openCalls: () => 0,
  load: () => ({ level: 'ok', queued: 0, manualPause: false }),
  ...over,
});

test('nothing happening is idle', () => assert.deepEqual(busyReasons(quiet()), []));

test('every kind of activity makes it busy, and says why', () => {
  const cases: [Partial<IdleSignals>, RegExp][] = [
    [{ fleetKnown: () => false }, /can't be seen/],
    [{ agents: () => [{ name: 'Session x', status: 'working' }] }, /1 agent working or waiting \(Session x\)/],
    [{ agents: () => [{ name: 'p', status: 'blocked' }] }, /working or waiting/],
    [{ workspaceAgents: () => [{ workspaceId: 'w1', status: 'working', queued: 0, approval: false }] }, /Workspace agent of w1 is working/],
    [{ workspaceAgents: () => [{ workspaceId: 'w1', status: 'idle', queued: 2, approval: false }] }, /2 queued turns/],
    [{ workspaceAgents: () => [{ workspaceId: 'w1', status: 'idle', queued: 0, approval: true }] }, /approval/],
    [{ workspaceAgents: () => [{ workspaceId: 'w1', status: 'idle', queued: 0, approval: false, switching: true }] }, /switching its harness or model/],
    [{ cloudLinks: () => [{ paneId: 'p1', state: 'detached' }] }, /1 cloud Session not attached to its box \(detached\)/],
    [{ runsInFlight: () => 1 }, /routine run/],
    [{ openCalls: () => 1 }, /live call/],
    [{ load: () => ({ level: 'busy', queued: 0, manualPause: false }) }, /Mac is busy/],
    [{ load: () => ({ level: 'ok', queued: 1, manualPause: false }) }, /launch queued/],
    [{ load: () => ({ level: 'ok', queued: 0, manualPause: true }) }, /paused/],
  ];
  for (const [over, why] of cases) assert.match(busyReasons(quiet(over)).join('|'), why);
});

test('the gate opens only after a quiet stretch, and any activity restarts it', () => {
  let now = 0;
  let busy = false;
  const gate = new IdleGate({ signals: quiet({ runsInFlight: () => (busy ? 1 : 0) }), now: () => now, quietMs: 120_000 });
  assert.equal(gate.check().idle, false);
  now = 60_000;
  assert.equal(gate.check().idle, false);
  now = 121_000;
  assert.equal(gate.check().idle, true);
  busy = true;
  assert.equal(gate.check().idle, false);
  busy = false;
  now = 200_000;
  assert.equal(gate.check().idle, false, 'the quiet stretch starts over');
  now = 330_000;
  assert.equal(gate.check().idle, true);
});
