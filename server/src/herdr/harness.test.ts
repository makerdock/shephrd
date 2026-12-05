import { test } from 'node:test';
import assert from 'node:assert/strict';
import { HARNESS_TOKEN, buildWorkspaces, harnessLabel, harnessOf, normalizeSnapshot } from './model.ts';
import { HarnessDetector, harnessFromProcesses } from './harness-detect.ts';
import type { HerdrAgent, RawHerdrAgent, RawHerdrSnapshot } from './types.ts';

// Runs under `npm test`. No herdr: snapshots are fixtures, process info is stubbed.

const agent = (a: Partial<HerdrAgent>) => ({ agent: 'unknown', ...a }) as HerdrAgent;

test('harnessOf: herdr kind wins, then the shephrd_harness stamp (agent or pane), then the agent session, else unknown', () => {
  assert.equal(harnessOf(agent({ agent: 'codex', tokens: { [HARNESS_TOKEN]: 'claude' } }), undefined), 'codex');
  assert.equal(harnessOf(agent({ tokens: { [HARNESS_TOKEN]: 'devin' } }), undefined), 'devin');
  assert.equal(harnessOf(agent({}), { tokens: { [HARNESS_TOKEN]: 'opencode' } }), 'opencode');
  assert.equal(harnessOf(agent({ agent_session: { agent: 'Claude', kind: 'id', source: 'herdr:claude', value: 'x' } }), undefined), 'claude');
  assert.equal(harnessOf(agent({}), undefined), 'unknown');
  assert.equal(harnessOf(agent({ agent: 'gemini' }), undefined), 'gemini');
});

test('harnessLabel: names people use; other kinds as they are', () => {
  assert.equal(harnessLabel('claude'), 'Claude Code');
  assert.equal(harnessLabel('devin'), 'Devin');
  assert.equal(harnessLabel('unknown'), 'harness not known yet');
  assert.equal(harnessLabel('droid'), 'droid');
});

test('buildWorkspaces: a tab still starting carries the harness Shephrd stamped, on the agent, the tab and its Workers', () => {
  const raw: RawHerdrSnapshot = {
    version: 'test',
    protocol: 19,
    workspaces: [{ workspace_id: 'w1', label: 'repo', number: 1, agent_status: 'idle', tab_count: 1, pane_count: 2 }],
    tabs: [{ tab_id: 't1', workspace_id: 'w1', label: 'Fix decode', number: 1, agent_status: 'idle', pane_count: 2 }],
    panes: [
      { pane_id: 'p0', tab_id: 't1', workspace_id: 'w1', cwd: '/repo', agent_status: 'unknown', tokens: { [HARNESS_TOKEN]: 'devin' } },
      { pane_id: 'p1', tab_id: 't9', workspace_id: 'w1', cwd: '/repo', agent_status: 'idle', tokens: { fleet_parent: 'p0' } },
    ],
    layouts: [],
    agents: [
      { agent_status: 'unknown', cwd: '/repo', pane_id: 'p0', tab_id: 't1', workspace_id: 'w1' } as RawHerdrAgent,
      { agent: 'codex', agent_status: 'working', cwd: '/repo', pane_id: 'p1', tab_id: 't9', workspace_id: 'w1', tokens: { fleet_parent: 'p0' } },
    ],
  };
  const [ws] = JSON.parse(JSON.stringify(buildWorkspaces(normalizeSnapshot(raw), () => 0, () => false)));
  const o = ws.orchestrators[0];
  assert.equal(o.agents[0].kind, 'unknown');
  assert.equal(o.agents[0].harness, 'devin');
  assert.equal(o.harness, 'devin');
  assert.equal(o.spawned[0].harness, 'codex');
});

test('harnessFromProcesses: known CLIs by name, argv0 or a Node script path; nothing for a shell', () => {
  assert.equal(harnessFromProcesses([{ pid: 1, name: '2.1.3', argv: ['claude', '--resume'] }]), 'claude');
  assert.equal(harnessFromProcesses([{ pid: 1, name: 'node', argv: ['node', '/usr/lib/node_modules/@openai/codex/bin/codex.js'] }]), 'codex');
  assert.equal(harnessFromProcesses([{ pid: 1, name: 'devin' }]), 'devin');
  assert.equal(harnessFromProcesses([{ pid: 1, name: 'zsh', argv: ['-zsh'] }]), null);
  assert.equal(harnessFromProcesses([{ pid: 1, name: 'vim', argv: ['vim', 'claude.md'] }]), null);
});

test('HarnessDetector: stamps an unknown pane once from its process, skips known ones, retries after a while', async () => {
  let t = 0;
  const stamps: [string, Record<string, string>][] = [];
  const asked: string[] = [];
  const procs: Record<string, { pid: number; name: string; argv?: string[] }[]> = { pA: [{ pid: 1, name: 'opencode' }], pB: [{ pid: 2, name: 'zsh' }] };
  const d = new HarnessDetector({ processes: async (p) => (asked.push(p), procs[p] ?? []), stamp: async (p, tok) => void stamps.push([p, tok]) }, () => t);
  const snap = {
    panes: [],
    agents: [agent({ pane_id: 'pA' }), agent({ pane_id: 'pB' }), agent({ pane_id: 'pC', agent: 'claude' })],
  };
  assert.deepEqual(await d.observe(snap), ['pA']);
  assert.deepEqual(stamps, [['pA', { [HARNESS_TOKEN]: 'opencode' }]]);
  assert.deepEqual(asked.sort(), ['pA', 'pB']);
  await d.observe(snap);
  assert.equal(asked.length, 2, 'not asked again before the retry window');
  t = 60_000;
  await d.observe(snap);
  assert.equal(asked.length, 4);
});
