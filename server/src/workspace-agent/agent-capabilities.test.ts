import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import type { CapabilityInventory } from '@shephrd/shared';
import { resolve } from '../capabilities/policy.ts';
import {
  claudeSkillNames,
  deniedMcpNames,
  guardDecision,
  knownSkills,
  liveCapabilities,
  liveInit,
  mcpToolPrefix,
  workspaceAgentPaneId,
  workspaceAgentToolOptions,
} from './agent.ts';

/** The Workspace agent's Agent tools (#133): the SDK init message → live AgentCapabilities, and the policy → SDK options. */

const inventory: CapabilityInventory = {
  mcps: [
    { name: 'figma', harnesses: { claude: { present: true, enabled: true, scope: 'user', transport: 'http', command: null } }, sensitive: false, sensitiveReasons: [] },
    { name: 'moneta', harnesses: { claude: { present: true, enabled: true, scope: 'user', transport: 'stdio', command: 'node' } }, sensitive: true, sensitiveReasons: ['private-data'] },
    { name: 'plugin:shephrd:shephrd', harnesses: { claude: { present: true, enabled: true, scope: 'plugin', transport: 'stdio', command: 'node' } }, sensitive: false, sensitiveReasons: [] },
  ],
  skills: [
    { name: 'fleet-task', harnesses: { claude: 'user' } },
    { name: 'tidycoder', harnesses: { claude: 'user' } },
    { name: 'vercel:nextjs', harnesses: { claude: 'plugin' } },
    { name: 'codex-only', harnesses: { codex: 'user' } },
  ],
  errors: [],
  builtAt: 1,
};

/** A fake SDK `system/init` message: only the fields the agent reads, plus noise it must drop. */
const init = {
  type: 'system' as const,
  subtype: 'init' as const,
  session_id: 's1',
  mcp_servers: [
    { name: 'shephrd', status: 'connected', source: 'sdk' },
    { name: 'composio', status: 'pending', source: 'dynamic' },
    { name: 'figma', status: 'connected', source: 'user' },
    { name: 'moneta', status: 'needs-auth', source: 'user' },
    { name: 'plugin:shephrd:shephrd', status: 'connected', source: 'plugin' },
    { name: 'off-one', status: 'disabled', source: 'project' },
    { name: 'claude.ai Gmail', status: 'weird-new-status', source: 'claudeai' },
  ],
  skills: ['fleet-task', 'tidycoder', 'simplify', 'vercel:nextjs'],
  plugins: [{ name: 'shephrd', path: '/Users/someone/.claude/plugins/shephrd', version: '1.0.0' }],
  plugin_errors: [{ plugin: 'broken@market', type: 'path-not-found', message: 'no plugin.json\nat line 2' }],
};

const inherit = { mcp: { deny: [], optIn: [] }, skills: { deny: [] } };

describe('Workspace agent live capabilities', () => {
  it('init message → AgentCapabilities (source live, names only)', () => {
    const kept = liveInit(init);
    assert.deepEqual(kept.plugins, [{ name: 'shephrd', version: '1.0.0' }], 'plugin paths are dropped');
    const resolved = resolve(inherit, inventory, 'workspace-agent');
    const caps = liveCapabilities('w1', kept.mcpServers, kept, resolved, inventory, 42);
    assert.equal(caps.paneId, workspaceAgentPaneId('w1'));
    assert.equal(caps.paneId, 'workspace-agent:w1');
    assert.equal(caps.source, 'live');
    assert.equal(caps.harness, 'claude');
    assert.equal(caps.observedAt, 42);
    assert.deepEqual(caps.mcps, [
      { name: 'shephrd', status: 'connected', scope: 'shephrd' },
      { name: 'composio', status: 'pending', scope: 'composio' },
      { name: 'figma', status: 'connected', scope: 'user' },
      // The Workspace agent keeps sensitive MCPs (the user's own chat): not denied, not flagged.
      { name: 'moneta', status: 'needs-auth', scope: 'user' },
      // `plugin:shephrd:shephrd` is left out: always denied for the Workspace agent (V1) as a duplicate of the
      // in-process `shephrd`, so it isn't one of its tools and isn't listed as "denied".
      // `disabled` is left out; an unknown status reads as pending.
      { name: 'claude.ai Gmail', status: 'pending', scope: 'claudeai' },
    ]);
    assert.deepEqual(caps.skills, [
      { name: 'fleet-task', scope: 'user', enabled: true },
      { name: 'tidycoder', scope: 'user', enabled: true },
      { name: 'simplify', scope: 'user', enabled: true },
      { name: 'vercel:nextjs', scope: 'plugin', enabled: true },
    ]);
    assert.deepEqual(caps.pluginErrors, ['broken@market (path-not-found): no plugin.json at line 2']);
  });

  it('a denied MCP shows denied and a denied skill shows disabled', () => {
    const resolved = resolve({ mcp: { deny: ['figma'], optIn: [] }, skills: { deny: ['tidycoder'] } }, inventory, 'workspace-agent');
    // The SDK leaves a filtered-out skill out of init.skills: it comes back from the inventory as disabled.
    const caps = liveCapabilities('w1', liveInit(init).mcpServers, { skills: ['fleet-task', 'simplify'], pluginErrors: [] }, resolved, inventory, 1);
    assert.equal(caps.mcps.find((m) => m.name === 'figma')?.status, 'denied');
    assert.deepEqual(caps.skills, [
      { name: 'fleet-task', scope: 'user', enabled: true },
      { name: 'simplify', scope: 'user', enabled: true },
      { name: 'tidycoder', scope: 'user', enabled: false },
    ]);
  });
});

describe('Workspace agent tool options from the policy', () => {
  it('inherit: only the edit tools and the shephrd plugin stdio server are disallowed; skills left to the CLI', () => {
    const opts = workspaceAgentToolOptions(resolve(inherit, inventory, 'workspace-agent'), claudeSkillNames(inventory));
    assert.deepEqual(opts.disallowedTools, ['Edit', 'Write', 'MultiEdit', 'NotebookEdit', 'mcp__plugin_shephrd_shephrd']);
    assert.equal('skills' in opts, false);
  });

  it('denied MCP → mcp__<name> disallowedTools entry; denied skill excluded from the skills allowlist', () => {
    const resolved = resolve({ mcp: { deny: ['figma', 'claude.ai Gmail'], optIn: [] }, skills: { deny: ['tidycoder'] } }, inventory, 'workspace-agent');
    const opts = workspaceAgentToolOptions(resolved, [...claudeSkillNames(inventory), 'simplify', 'fleet-task']);
    assert.ok(opts.disallowedTools.includes('mcp__figma'));
    assert.ok(opts.disallowedTools.includes('mcp__claude_ai_Gmail'));
    assert.ok(opts.disallowedTools.includes('mcp__plugin_shephrd_shephrd'));
    assert.ok(opts.disallowedTools.includes('Edit'));
    assert.deepEqual(opts.skills, ['fleet-task', 'simplify', 'vercel:nextjs']);
    assert.ok(!opts.skills!.includes('codex-only'), 'a skill only Codex has is not a Claude skill');
  });

  it('the in-process shephrd server can never be denied and never waits on the auto-mode classifier', () => {
    const resolved = resolve({ mcp: { deny: ['shephrd'], optIn: [] }, skills: { deny: [] } }, inventory, 'workspace-agent');
    const opts = workspaceAgentToolOptions(resolved, []);
    assert.ok(!deniedMcpNames(resolved).includes('shephrd'));
    assert.ok(!opts.disallowedTools.includes('mcp__shephrd'));
    assert.deepEqual(opts.allowedTools, [], 'a bare allowedTools entry shadows canUseTool (SDK warning); guardDecision approves instead');
    assert.equal(guardDecision('mcp__shephrd__merge_pr', {})?.decision, 'allow');
    assert.equal(guardDecision('Edit', {})?.decision, 'deny', 'the guard still gates edits');
    assert.equal(guardDecision('mcp__figma__x', {}), null);
  });

  it('mcpToolPrefix matches Claude Code tool names', () => {
    assert.equal(mcpToolPrefix('plugin:shephrd:shephrd'), 'mcp__plugin_shephrd_shephrd');
    assert.equal(mcpToolPrefix('claude.ai Claude Docs'), 'mcp__claude_ai_Claude_Docs');
    assert.equal(mcpToolPrefix('linear-server'), 'mcp__linear-server');
  });
});

describe('Workspace agent skills allowlist', () => {
  it('a skill outside the allowlist is reported disabled', () => {
    const resolved = resolve({ mcp: { deny: [], optIn: [] }, skills: { deny: ['tidycoder'] } }, inventory, 'workspace-agent');
    // init.skills lists every discovered skill even when the SDK filtered them (checked against SDK 0.3.330).
    const caps = liveCapabilities('w1', [], { skills: ['fleet-task', 'tidycoder', 'simplify'], pluginErrors: [] }, resolved, inventory, 1, ['fleet-task', 'vercel:nextjs']);
    assert.deepEqual(caps.skills, [
      { name: 'fleet-task', scope: 'user', enabled: true },
      { name: 'tidycoder', scope: 'user', enabled: false },
      { name: 'simplify', scope: 'user', enabled: false },
    ]);
  });

  it('knownSkills starts from the inventory Claude skills', () => {
    assert.deepEqual(knownSkills(inventory).sort(), ['fleet-task', 'tidycoder', 'vercel:nextjs']);
  });
});
