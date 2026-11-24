import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { beforeEach, describe, it } from 'node:test';
import type { CapabilityInventory, McpInventoryEntry } from '@shephrd/shared';

/**
 * The per-Workspace Agent tools policy: the store (default inherit, validation, 0600), the opt-in audit log (names
 * only), and the pure resolver (deny for both targets, sensitive off for Sessions until opted in). A temp dataDir only.
 */
const tmp = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'shephrd-capabilities-')));
process.env.SHEPHRD_DATA_DIR = tmp;
const { getPolicy, setPolicy, resolve, defaultPolicy, auditFile, PolicyError } = await import('./policy.ts');

const policyFile = path.join(tmp, 'capabilities.json');

function mcp(name: string, sensitive = false): McpInventoryEntry {
  return {
    name,
    harnesses: { claude: { present: true, enabled: true, scope: 'user', transport: 'stdio', command: 'npx' } },
    sensitive,
    sensitiveReasons: sensitive ? ['private-data'] : [],
  };
}

const inventory: CapabilityInventory = {
  mcps: [mcp('figma'), mcp('moneta', true), mcp('linear-server', true), mcp('plugin:shephrd:shephrd')],
  skills: [{ name: 'fleet-task', harnesses: { claude: 'user' } }],
  errors: [],
  builtAt: 1,
};

const mode = (f: string) => fs.statSync(f).mode & 0o777;
const auditLines = () => (fs.existsSync(auditFile()) ? fs.readFileSync(auditFile(), 'utf8').trim().split('\n').filter(Boolean).map((l) => JSON.parse(l)) : []);

beforeEach(() => {
  fs.rmSync(policyFile, { force: true });
  fs.rmSync(auditFile(), { force: true });
});

describe('policy store', () => {
  it('defaults to inherit for a Workspace with no entry', () => {
    assert.deepEqual(getPolicy('w1'), defaultPolicy());
    assert.deepEqual(getPolicy('w1'), { mcp: { deny: [], optIn: [] }, skills: { deny: [] } });
    assert.equal(fs.existsSync(policyFile), false);
  });

  it('stores per Workspace, de-dupes, and writes the file 0600', () => {
    const stored = setPolicy('w1', { mcp: { deny: ['figma', 'figma', ' railway '], optIn: ['moneta'] }, skills: { deny: ['b', 'a', 'a'] } });
    assert.deepEqual(stored, { mcp: { deny: ['figma', 'railway'], optIn: ['moneta'] }, skills: { deny: ['a', 'b'] } });
    assert.deepEqual(getPolicy('w1'), stored);
    assert.deepEqual(getPolicy('w2'), defaultPolicy());
    assert.equal(mode(policyFile), 0o600);
    assert.deepEqual(Object.keys(JSON.parse(fs.readFileSync(policyFile, 'utf8')).workspaces), ['w1']);
  });

  it('refuses invalid names and writes nothing', () => {
    for (const bad of ['', 'a b', '../etc', 'x/y', 'k="v"', 42]) {
      assert.throws(() => setPolicy('w1', { mcp: { deny: [bad as string], optIn: [] }, skills: { deny: [] } }), PolicyError);
    }
    assert.throws(() => setPolicy('w1', { mcp: { deny: 'figma' as unknown as string[], optIn: [] }, skills: { deny: [] } }), PolicyError);
    assert.throws(() => setPolicy('', defaultPolicy()), PolicyError);
    assert.equal(fs.existsSync(policyFile), false);
  });

  it('reads a damaged file as inherit', () => {
    fs.writeFileSync(policyFile, '{not json');
    assert.deepEqual(getPolicy('w1'), defaultPolicy());
  });
});

describe('opt-in audit log', () => {
  it('appends a names-only line on opt-in and opt-out, 0600', () => {
    setPolicy('w1', { mcp: { deny: ['figma'], optIn: [] }, skills: { deny: ['fleet-task'] } }, 'user', 100);
    assert.equal(fs.existsSync(auditFile()), false, 'deny changes are not audited');

    setPolicy('w1', { mcp: { deny: [], optIn: ['moneta', 'linear-server'] }, skills: { deny: [] } }, 'user', 200);
    setPolicy('w1', { mcp: { deny: [], optIn: ['linear-server'] }, skills: { deny: [] } }, 'workspace-agent', 300);
    setPolicy('w1', { mcp: { deny: [], optIn: ['linear-server'] }, skills: { deny: [] } }, 'user', 400);

    assert.deepEqual(auditLines(), [
      { at: 200, workspaceId: 'w1', mcp: 'linear-server', action: 'opt-in', by: 'user' },
      { at: 200, workspaceId: 'w1', mcp: 'moneta', action: 'opt-in', by: 'user' },
      { at: 300, workspaceId: 'w1', mcp: 'moneta', action: 'opt-out', by: 'workspace-agent' },
    ]);
    for (const l of auditLines()) assert.deepEqual(Object.keys(l).sort(), ['action', 'at', 'by', 'mcp', 'workspaceId']);
    assert.equal(mode(auditFile()), 0o600);
  });
});

describe('resolve', () => {
  it('inherit: a Session loses only the sensitive MCPs; the Workspace agent loses nothing', () => {
    assert.deepEqual(resolve(defaultPolicy(), inventory, 'session'), {
      deniedMcps: ['linear-server', 'moneta'],
      deniedSkills: [],
      sensitiveDenied: ['linear-server', 'moneta'],
    });
    assert.deepEqual(resolve(defaultPolicy(), inventory, 'workspace-agent'), { deniedMcps: [], deniedSkills: [], sensitiveDenied: [] });
  });

  it('deny applies to both targets', () => {
    const p = { mcp: { deny: ['figma', 'moneta'], optIn: [] }, skills: { deny: ['fleet-task'] } };
    assert.deepEqual(resolve(p, inventory, 'workspace-agent'), { deniedMcps: ['figma', 'moneta'], deniedSkills: ['fleet-task'], sensitiveDenied: [] });
    assert.deepEqual(resolve(p, inventory, 'session'), {
      deniedMcps: ['figma', 'linear-server', 'moneta'],
      deniedSkills: ['fleet-task'],
      // moneta is denied outright, so only linear-server is down to sensitivity.
      sensitiveDenied: ['linear-server'],
    });
  });

  it('optIn re-enables a sensitive MCP for Sessions, but never overrides deny', () => {
    const p = { mcp: { deny: [], optIn: ['moneta'] }, skills: { deny: [] } };
    assert.deepEqual(resolve(p, inventory, 'session'), { deniedMcps: ['linear-server'], deniedSkills: [], sensitiveDenied: ['linear-server'] });
    const both = { mcp: { deny: ['moneta'], optIn: ['moneta'] }, skills: { deny: [] } };
    assert.deepEqual(resolve(both, inventory, 'session').deniedMcps, ['linear-server', 'moneta']);
  });

  it('round-trips through the store', () => {
    setPolicy('w1', { mcp: { deny: [], optIn: ['linear-server', 'moneta'] }, skills: { deny: [] } });
    assert.deepEqual(resolve(getPolicy('w1'), inventory, 'session'), { deniedMcps: [], deniedSkills: [], sensitiveDenied: [] });
  });
});
