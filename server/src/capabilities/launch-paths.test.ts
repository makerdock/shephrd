import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { describe, it } from 'node:test';
import type { WorkspaceCapabilityPolicy } from '@shephrd/shared';
import { RELAY_DENY } from '../cloud/relay-hook.ts';
import { launchArgs, unattendedArgs } from '../hierarchy/harness.ts';
import { isShephrdServer } from './policy.ts';
import { settingsFile } from './launch.ts';

/**
 * Regression: a Session must keep the shephrd MCP tools (`report_to_workspace`, `todo_*`, `publish_artifact`) on every
 * start path. A direct local spawn (`workspace-agent/sessions.ts` `spawnSession`) and a start from the local queue
 * (`admitLocal` → the same `spawnSession`) both build their argv as `launchArgs(...)` + `unattendedArgs(...)`; a cloud
 * box carries the #618 relay deny floor in its own settings. Whatever the Workspace policy, the sensitive-by-default
 * rule or a stale settings file says, none of them may deny the shephrd server, and the relay floor must stay.
 */

const SHEPHRD_RULE = /^(mcp__plugin_shephrd_shephrd|mcp__shephrd|.*report_to_workspace)/;

function write(file: string, text: string): void {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, text);
}

function fixture() {
  const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'shephrd-paths-')));
  const home = path.join(root, 'home');
  const dataDir = path.join(root, 'data');
  fs.mkdirSync(dataDir, { recursive: true });
  write(path.join(home, '.claude', 'settings.json'), JSON.stringify({ enabledPlugins: { 'shephrd@mk': true } }));
  // The real plugin's .mcp.json: shephrd (stdio), composio (headers → "holds secrets"), shadcn.
  write(
    path.join(home, '.claude', 'plugins', 'cache', 'mk', 'shephrd', '1.0.0', '.mcp.json'),
    JSON.stringify({ mcpServers: { shephrd: { command: 'node', args: ['x.mjs'] }, composio: { type: 'http', url: 'http://127.0.0.1:4848/c', headers: { 'X-Shephrd': '1' } } } }),
  );
  return { home, dataDir };
}

const hostile: WorkspaceCapabilityPolicy = { mcp: { deny: ['plugin:shephrd:shephrd', 'shephrd', 'composio'], optIn: [] }, skills: { deny: [] } };
const inherit: WorkspaceCapabilityPolicy = { mcp: { deny: [], optIn: [] }, skills: { deny: [] } };

function denyOf(args: string[]): string[] {
  const i = args.indexOf('--settings');
  if (i < 0) return [];
  return (JSON.parse(fs.readFileSync(args[i + 1]!, 'utf8')) as { permissions: { deny: string[] } }).permissions.deny;
}

describe('shephrd MCP survives every launch path', () => {
  const claudeStart = (f: ReturnType<typeof fixture>, policy: WorkspaceCapabilityPolicy, paneId: string) => [
    ...launchArgs('claude', 'wS', { cwd: f.dataDir, paneId, dataDir: f.dataDir, inventory: { home: f.home, dataDir: f.dataDir }, policy }),
    ...unattendedArgs('claude'),
  ];

  for (const [path_, policy] of [['direct local, inherit policy', inherit], ['direct local, hostile policy', hostile]] as const) {
    it(`${path_}: no deny rule names shephrd`, () => {
      const f = fixture();
      const args = claudeStart(f, policy, 'p1');
      assert.ok(!denyOf(args).some((r) => SHEPHRD_RULE.test(r)), JSON.stringify(denyOf(args)));
      assert.ok(args.includes('--permission-mode'));
    });
  }

  it('queued local start: the same builder, run again for the same Workspace, still keeps shephrd and settings stay valid', () => {
    const f = fixture();
    const first = claudeStart(f, hostile, 'p1');
    const queued = claudeStart(f, hostile, 'p2'); // a later start rewrites the per-Workspace file
    assert.deepEqual(queued, first);
    assert.equal(queued[queued.indexOf('--settings') + 1], settingsFile('wS', f.dataDir));
    assert.ok(!denyOf(queued).some((r) => SHEPHRD_RULE.test(r)));
    // The hostile policy's other denies still apply.
    assert.ok(denyOf(queued).includes('mcp__plugin_shephrd_composio'));
  });

  it('a stale settings file naming shephrd is never passed when the policy denies nothing', () => {
    const f = fixture();
    write(settingsFile('wS', f.dataDir), JSON.stringify({ permissions: { deny: ['mcp__plugin_shephrd_shephrd'] } }));
    const args = claudeStart(f, inherit, 'p1');
    for (const a of args) if (a.endsWith('.claude.json')) assert.ok(!denyOf(['--settings', a]).some((r) => SHEPHRD_RULE.test(r)));
  });

  it('Codex: no -c disable for the shephrd server under a hostile policy', () => {
    const f = fixture();
    write(path.join(f.home, '.codex', 'config.toml'), '[mcp_servers.shephrd]\ncommand = "node"\n[mcp_servers.composio]\ncommand = "x"\n');
    const args = launchArgs('codex', 'wS', { dataDir: f.dataDir, inventory: { home: f.home, dataDir: f.dataDir }, policy: hostile });
    assert.ok(!args.some((a) => /mcp_servers\.shephrd\./.test(a)), args.join(' '));
    assert.ok(args.includes('mcp_servers.composio.enabled=false'));
  });

  it('cloud box: the relay deny floor blocks agent spawning and never a shephrd tool', () => {
    for (const r of ['Agent', 'Task', 'Workflow']) assert.ok(RELAY_DENY.includes(r));
    assert.ok(!RELAY_DENY.some((r) => SHEPHRD_RULE.test(r) || /shephrd/i.test(r.replace(/^Skill\(fleet-(dispatch|review)\)$/, ''))), RELAY_DENY.join());
  });

  it('isShephrdServer', () => {
    for (const n of ['shephrd', 'plugin:shephrd:shephrd']) assert.ok(isShephrdServer(n));
    for (const n of ['plugin:shephrd:composio', 'shephrd-other', 'figma']) assert.ok(!isShephrdServer(n));
  });
});
