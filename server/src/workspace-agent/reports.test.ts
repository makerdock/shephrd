import { test, mock } from 'node:test';
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import type { Orchestrator, SpawnedAgent } from '@shephrd/shared';
import type { Fleet } from '../fleet.ts';
import type { WorkspaceAgents } from './agent.ts';
import { wireReports } from './reports.ts';

// A fleet run's Workers live in their own herdr worktree workspaces (`wJ:p1`), not in their Session's (`w2`). Their facts
// were scope-checked by that pane id, read as "another Workspace" and dropped (prod: `[reports] dropped a fact about
// wJ:p1 routed to Workspace w2`), so the Workspace agent never heard its Workers were blocked, finished or gone.

const session = (id: string, workspaceId: string): Orchestrator =>
  ({ id, name: 'Fleet on Instabox', workspaceId, leadPaneId: id.replace(':t', ':p'), level: 'project', spawned: [] }) as unknown as Orchestrator;
const worker = (paneId: string, workspaceId: string): SpawnedAgent =>
  ({ paneId, workspaceId, role: 'task', harness: 'claude', status: 'working', topic: 'T3: tool images' }) as unknown as SpawnedAgent;

function setup(workspaceIds: string[]) {
  const fleet = new EventEmitter() as EventEmitter & { state: unknown; orchestrators: () => Orchestrator[] };
  const orchestrators: Orchestrator[] = [];
  fleet.state = { workspaces: workspaceIds.map((id) => ({ id, orchestrators: [] })) };
  fleet.orchestrators = () => orchestrators;
  const reports = new Map<string, string[]>();
  const agents = { get: (ws: string) => ({ report: (text: string) => reports.set(ws, [...(reports.get(ws) ?? []), text]) }) };
  const warnings: string[] = [];
  const warn = mock.method(console, 'warn', (msg: string) => void warnings.push(msg));
  const note = wireReports(fleet as unknown as Fleet, agents as unknown as WorkspaceAgents);
  return { fleet, orchestrators, reports, warnings, note, done: () => warn.mock.restore() };
}

const BATCH = 46_000;

test("a Worker in its own herdr worktree workspace reaches its Session's Workspace agent", () => {
  mock.timers.enable({ apis: ['setTimeout'] });
  try {
    const t = setup(['w1', 'w2']);
    const o = session('w2:t4', 'w2');
    t.orchestrators.push(o);
    t.fleet.emit('worker-status', { orchestrator: o, worker: worker('wJ:p1', 'wJ'), from: 'working', to: 'blocked' });
    t.fleet.emit('worker-gone', { paneId: 'wK:p1', orchestratorId: 'w2:t4' });
    mock.timers.tick(BATCH);
    const said = (t.reports.get('w2') ?? []).join('\n');
    assert.match(said, /wJ:p1.*is blocked/);
    assert.match(said, /Worker wK:p1 .* is gone/);
    assert.deepEqual(t.warnings, []);
    t.done();
  } finally {
    mock.timers.reset();
  }
});

test("a fact about another Shephrd Workspace's Session is still dropped, and warned about once", () => {
  mock.timers.enable({ apis: ['setTimeout'] });
  try {
    const t = setup(['w1', 'w2', 'w3']);
    // Routed to w2, but the tab is w3's.
    for (let i = 0; i < 3; i++) t.note('w2', 'w3:t1', `"other" [w3:t1] ended a turn ${i}.`);
    // A Worker whose Session is w3's, routed to w2.
    t.fleet.emit('worker-status', { orchestrator: { ...session('w3:t1', 'w3'), workspaceId: 'w2' }, worker: worker('wJ:p1', 'wJ'), from: null, to: 'working' });
    mock.timers.tick(BATCH);
    assert.equal(t.reports.get('w2'), undefined);
    assert.equal(t.warnings.length, 1, t.warnings.join('\n'));
    assert.match(t.warnings[0]!, /w3:t1 .*Workspace w3.* routed to Workspace w2/);
    t.done();
  } finally {
    mock.timers.reset();
  }
});

test('a stale ref whose herdr workspace is gone is ignored quietly', () => {
  mock.timers.enable({ apis: ['setTimeout'] });
  try {
    const t = setup(['w1', 'w2']);
    // `wZ` is no Shephrd Workspace (closed, or a worktree that's gone) and nothing ties `wZ:t9` to w2.
    t.note('w2', 'wZ:t9', '"old" [wZ:t9] was closed.');
    mock.timers.tick(BATCH);
    assert.equal(t.reports.get('w2'), undefined);
    assert.deepEqual(t.warnings, []);
    t.done();
  } finally {
    mock.timers.reset();
  }
});
