import { test } from 'node:test';
import assert from 'node:assert/strict';
import { UNKNOWN_AGENT_KIND, agentKind, buildWorkspaces, normalizeSnapshot } from './model.ts';
import type { RawHerdrAgent, RawHerdrSnapshot } from './types.ts';

// Runs under `npm test`. No herdr: the snapshot is a fixture shaped like `session.snapshot` (protocol 19).

/** One workspace with one tab ("Fix decode") holding the given agents, one pane each. */
function snapshot(agents: Partial<RawHerdrAgent>[]): RawHerdrSnapshot {
  return {
    version: 'test',
    protocol: 19,
    workspaces: [{ workspace_id: 'w1', label: 'repo', number: 1, agent_status: 'idle', tab_count: 1, pane_count: agents.length }],
    tabs: [{ tab_id: 't1', workspace_id: 'w1', label: 'Fix decode', number: 1, agent_status: 'idle', pane_count: agents.length }],
    panes: agents.map((_, i) => ({ pane_id: `p${i}`, tab_id: 't1', workspace_id: 'w1', cwd: '/repo', agent_status: 'idle' })),
    layouts: [],
    agents: agents.map((a, i) => ({ agent_status: 'idle', cwd: '/repo', pane_id: `p${i}`, tab_id: 't1', workspace_id: 'w1', ...a })),
  };
}

/** The `state` event's agents, as the Mac app receives them: built, then through JSON. */
function wireAgents(raw: RawHerdrSnapshot): Record<string, unknown>[] {
  const workspaces = buildWorkspaces(normalizeSnapshot(raw), () => 0, () => false);
  return JSON.parse(JSON.stringify(workspaces))[0].orchestrators[0].agents;
}

test('agentKind: herdr kind, or unknown when absent, null or blank', () => {
  assert.equal(agentKind({ agent: 'claude' } as RawHerdrAgent), 'claude');
  assert.equal(agentKind({} as RawHerdrAgent), UNKNOWN_AGENT_KIND);
  assert.equal(agentKind({ agent: null } as RawHerdrAgent), UNKNOWN_AGENT_KIND);
  assert.equal(agentKind({ agent: '  ' } as RawHerdrAgent), UNKNOWN_AGENT_KIND);
});

test('a starting tab whose named agent has no kind serialises with kind "unknown"', () => {
  // The live case behind "1 event didn't decode": a spawned Session's agent is named, but herdr has not detected it yet.
  const [agent] = wireAgents(snapshot([{ name: 'fix-decode', launch_pending: true } as Partial<RawHerdrAgent>]));
  assert.equal(agent!.kind, 'unknown');
  assert.equal(agent!.handle, 'fix-decode');
  assert.equal(agent!.name, 'Fix decode');
});

test('a starting tab whose unnamed agent has no kind still builds (it used to throw in agentHandles)', () => {
  const [agent] = wireAgents(snapshot([{ agent: null }]));
  assert.equal(agent!.kind, 'unknown');
  assert.equal(agent!.handle, 'unknown');
});

test('a known kind passes through unchanged, next to a starting agent', () => {
  const agents = wireAgents(snapshot([{ agent: 'claude' }, {}]));
  assert.deepEqual(agents.map((a) => a.kind), ['claude', 'unknown']);
  assert.deepEqual(agents.map((a) => a.handle), ['claude', 'unknown']);
});

test('a starting Worker (stamped, no kind) is listed under spawned with kind "unknown"', () => {
  const raw = snapshot([{ agent: 'claude' }, { tokens: { fleet_parent: 'p0', fleet_role: 'task' } }]);
  const workspaces = JSON.parse(JSON.stringify(buildWorkspaces(normalizeSnapshot(raw), () => 0, () => false)));
  assert.deepEqual(workspaces[0].orchestrators[0].spawned.map((s: { kind: string }) => s.kind), ['unknown']);
});

test('a local Project (no parent stamp) with runner stamps gets a placement, not a session; a bare one gets neither', () => {
  const stamped = snapshot([{ agent: 'claude', tokens: { shephrd_runner_reason: 'Instabox at capacity', shephrd_runner_by: 'server-fallback', shephrd_runner_code: 'instabox-at-capacity' } }]);
  const o = JSON.parse(JSON.stringify(buildWorkspaces(normalizeSnapshot(stamped), () => 0, () => false)))[0].orchestrators[0];
  assert.equal(o.session, undefined);
  assert.deepEqual(o.placement, { runnerReason: 'Instabox at capacity', runnerBy: 'server-fallback', runnerCode: 'instabox-at-capacity' });
  const bare = JSON.parse(JSON.stringify(buildWorkspaces(normalizeSnapshot(snapshot([{ agent: 'claude' }])), () => 0, () => false)))[0].orchestrators[0];
  assert.equal(bare.placement, undefined);
  const junk = JSON.parse(JSON.stringify(buildWorkspaces(normalizeSnapshot(snapshot([{ agent: 'claude', tokens: { shephrd_runner_code: 'nope' } }])), () => 0, () => false)))[0].orchestrators[0];
  assert.equal(junk.placement, undefined);
});
