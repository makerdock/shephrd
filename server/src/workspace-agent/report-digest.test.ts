import assert from 'node:assert/strict';
import { test } from 'node:test';
import type { Workspace } from '@shephrd/shared';
import type { Fleet } from '../fleet.ts';
import { WorkspaceAgents } from './agent.ts';
import type { BackendEvents } from './backend.ts';
import { wireReports } from './reports.ts';

// The held facts and the real `WorkspaceAgent`: a turn takes them in its context, its end settles them, and a report
// still being decided goes before the next one.

type Internal = { backend: unknown; backendEvents: BackendEvents; idleTimer: NodeJS.Timeout | null; turnContext(i: { hook_event_name: string; prompt?: string }): Promise<{ hookSpecificOutput?: { additionalContext: string } }> };

function rig(id: string) {
  const ws = { id, name: 'W', root: '/tmp', orchestrators: [] } as unknown as Workspace;
  const fleet = { on() {}, state: { workspaces: [ws] }, orchestrators: () => [] } as unknown as Fleet;
  const agents = new WorkspaceAgents(fleet, () => {});
  const note = wireReports(fleet, agents);
  const agent = agents.get(id);
  const a = agent as unknown as Internal;
  const pushed: string[] = [];
  a.backend = { kind: 'acpx', supportsImages: false, start() {}, pushUser() {}, pushSystem: (t: string) => void pushed.push(t), close() {} };
  const context = async () => (await a.turnContext({ hook_event_name: 'UserPromptSubmit' })).hookSpecificOutput!.additionalContext;
  return { agents, agent, a, note, pushed, context, end: () => clearTimeout(a.idleTimer ?? undefined) };
}

test('a turn takes the held facts; its good end forgets them, a failed one gives them back', async () => {
  const r = rig('wdig1');
  r.note('wdig1', 'x', 'A worker started.', 'x', 'worker-started');
  assert.deepEqual(r.pushed, []);
  assert.match(await r.context(), /Since your last turn \(1 routine updates?;[^\n]*\n- 0m ago: A worker started\.\n<\/shephrd-context>/);
  assert.doesNotMatch(await r.context(), /A worker started/);
  r.agent.report('news');
  r.a.backendEvents.turnEnded('Turn ended: error_during_execution');
  assert.match(await r.context(), /A worker started/);
  r.agent.report('more');
  r.a.backendEvents.turnEnded(null);
  assert.doesNotMatch(await r.context(), /A worker started/);
  r.note('wdig1', 'x', 'pushed', 'x', 'pushed');
  await r.context();
  r.a.backendEvents.failed(new Error('gone')); // the process died in the middle of the turn
  assert.match(await r.context(), /pushed/);
  r.end();
});

test('a settings switch that replaces the backend in the middle of a turn gives its digest back', async () => {
  const r = rig('wdig4');
  r.note('wdig4', 'x', 'A worker started.', 'x', 'worker-started');
  assert.match(await r.context(), /A worker started/);
  const inner = r.a as unknown as { reconfigurePending: boolean; applyConfiguration(): void };
  inner.reconfigurePending = true;
  inner.applyConfiguration(); // the old backend's events are muted from here on
  assert.match(await r.context(), /A worker started/);
  r.end();
});

test("an agent's own report is delivered at once, and one still being decided goes before the next report of any kind", () => {
  const r = rig('wdig2');
  process.env.SHEPHRD_REPORT_DECIDER = 'shadow';
  try {
    r.agents.ownReport('wdig2', { ref: 's', status: 'progress', text: 'one', carriesRequest: false });
    assert.deepEqual(r.pushed, ['[report] one']);
    process.env.SHEPHRD_REPORT_DECIDER = 'on';
    r.agents.ownReport('wdig2', { ref: 's', status: 'progress', text: 'two', carriesRequest: false });
    assert.equal(r.pushed.length, 1);
    r.agent.report('three', 'reminder');
    assert.deepEqual(r.pushed, ['[report] one', '[report] two', '[reminder] three']);
  } finally {
    delete process.env.SHEPHRD_REPORT_DECIDER;
    r.end();
  }
});

test('report() says when the agent could not start', () => {
  const ws = { id: 'wdig3', name: 'W', root: null, orchestrators: [] } as unknown as Workspace;
  const agents = new WorkspaceAgents({ on() {}, state: { workspaces: [ws] }, orchestrators: () => [] } as unknown as Fleet, () => {});
  assert.equal(agents.get('wdig3').report('x'), false);
});
