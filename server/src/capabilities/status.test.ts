import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import type { AgentCapabilities, CapabilityInventory } from '@shephrd/shared';
import { clearAgentCapabilities, configuredCapabilities, getAgentCapabilities, onCapabilities, setAgentCapabilities } from './status.ts';
import { resolve } from './policy.ts';

/** The in-memory agent capabilities registry and the `source: 'config'` entry built for a Session at launch. */

const inventory: CapabilityInventory = {
  mcps: [
    { name: 'figma', harnesses: { claude: { present: true, enabled: true, scope: 'user', transport: 'http', command: null } }, sensitive: false, sensitiveReasons: [] },
    {
      name: 'moneta',
      harnesses: { claude: { present: true, enabled: true, scope: 'user', transport: 'stdio', command: 'node' } },
      sensitive: true,
      sensitiveReasons: ['private-data'],
    },
    { name: 'off', harnesses: { claude: { present: true, enabled: false, scope: 'project', transport: 'stdio', command: 'npx' } }, sensitive: false, sensitiveReasons: [] },
    { name: 'codex-only', harnesses: { codex: { present: true, enabled: true, scope: 'user', transport: 'stdio', command: 'uvx' } }, sensitive: false, sensitiveReasons: [] },
    { name: 'shephrd', harnesses: { claude: { present: true, enabled: true, scope: 'plugin', transport: 'http', command: null } }, sensitive: false, sensitiveReasons: [] },
  ],
  skills: [
    { name: 'fleet-task', harnesses: { claude: 'user', devin: 'user' } },
    { name: 'tidycoder', harnesses: { claude: 'user' } },
    { name: 'codex-skill', harnesses: { codex: 'user' } },
  ],
  errors: [],
  builtAt: 1,
};

describe('agent capabilities registry', () => {
  it('stores by pane id and emits on set', () => {
    const heard: AgentCapabilities[] = [];
    const off = onCapabilities((a) => heard.push(a));
    const a = configuredCapabilities('p1', 'w1', 'claude', inventory, resolve({ mcp: { deny: [], optIn: [] }, skills: { deny: [] } }, inventory, 'session'), 5);
    setAgentCapabilities(a);
    assert.deepEqual(getAgentCapabilities('p1'), a);
    assert.deepEqual(heard, [a]);

    const live: AgentCapabilities = { ...a, source: 'live', observedAt: 6 };
    setAgentCapabilities(live);
    assert.equal(getAgentCapabilities('p1')?.source, 'live');
    assert.equal(heard.length, 2);

    off();
    setAgentCapabilities({ ...a, paneId: 'p2' });
    assert.equal(heard.length, 2, 'unsubscribed listener hears nothing');
    clearAgentCapabilities('p2');
    assert.equal(getAgentCapabilities('p2'), null);
    assert.equal(getAgentCapabilities('nope'), null);
  });

  it('a throwing listener does not stop the others', () => {
    let heard = 0;
    const offA = onCapabilities(() => {
      throw new Error('boom');
    });
    const offB = onCapabilities(() => heard++);
    setAgentCapabilities({ paneId: 'p3', workspaceId: 'w1', harness: 'claude', mcps: [], skills: [], pluginErrors: [], observedAt: 1, source: 'config' });
    assert.equal(heard, 1);
    assert.ok(getAgentCapabilities('p3'));
    offA();
    offB();
  });
});

describe('configuredCapabilities', () => {
  it("builds a Session's config entry from the inventory and the resolved policy", () => {
    const resolved = resolve({ mcp: { deny: ['figma'], optIn: [] }, skills: { deny: ['tidycoder'] } }, inventory, 'session');
    assert.deepEqual(configuredCapabilities('p1', 'w1', 'claude', inventory, resolved, 42), {
      paneId: 'p1',
      workspaceId: 'w1',
      harness: 'claude',
      mcps: [
        { name: 'figma', status: 'denied', scope: 'user' },
        { name: 'moneta', status: 'denied', scope: 'user', sensitive: true },
        { name: 'shephrd', status: 'configured', scope: 'plugin' },
      ],
      skills: [
        { name: 'fleet-task', scope: 'user', enabled: true },
        { name: 'tidycoder', scope: 'user', enabled: false },
      ],
      pluginErrors: [],
      observedAt: 42,
      source: 'config',
    });
  });

  it("uses the given harness's entries only", () => {
    const resolved = resolve({ mcp: { deny: [], optIn: [] }, skills: { deny: [] } }, inventory, 'session');
    const c = configuredCapabilities('p1', 'w1', 'codex', inventory, resolved, 1);
    assert.deepEqual(c.mcps, [{ name: 'codex-only', status: 'configured', scope: 'user' }]);
    assert.deepEqual(c.skills, [{ name: 'codex-skill', scope: 'user', enabled: true }]);
  });
});
