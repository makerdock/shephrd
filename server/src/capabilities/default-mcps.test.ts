import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { beforeEach, describe, it } from 'node:test';
import { buildInventory, clearInventoryCache } from './inventory.ts';
import { claudeMcpRule } from './launch.ts';
import { defaultPolicy, resolve } from './policy.ts';

/**
 * The MCP servers every agent gets by default are the shephrd plugin's own `plugins/claude-code/.mcp.json` (Claude Code
 * Sessions locally, and boxes: prework reinstalls the plugin from the base branch). The shadcn MCP is one of them: no key,
 * so no env or headers (it must not read as `holds-secrets`), and it shows in Settings → Agent tools like any plugin server,
 * where a Workspace's `deny` switches it off.
 */
const PLUGIN_MCP = path.resolve(import.meta.dirname, '../../../plugins/claude-code/.mcp.json');

describe('default MCP servers', () => {
  beforeEach(clearInventoryCache);

  it('the plugin declares shadcn as `npx shadcn@latest mcp`, with no secrets', () => {
    const servers = (JSON.parse(fs.readFileSync(PLUGIN_MCP, 'utf8')) as { mcpServers: Record<string, Record<string, unknown>> }).mcpServers;
    assert.deepEqual(servers.shadcn, { command: 'npx', args: ['-y', 'shadcn@latest', 'mcp'] });
    assert.ok(servers.shephrd && servers.composio, 'the others are still there');
  });

  it('appears in the inventory as plugin:shephrd:shadcn, not sensitive, and a Workspace can deny it', () => {
    const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'shephrd-default-mcp-')));
    try {
      const home = path.join(root, 'home');
      const dir = path.join(home, '.claude', 'plugins', 'cache', 'shephrd', 'shephrd', '1.0.0');
      fs.mkdirSync(path.join(dir, '.claude-plugin'), { recursive: true });
      fs.writeFileSync(path.join(dir, '.claude-plugin', 'plugin.json'), JSON.stringify({ name: 'shephrd' }));
      fs.copyFileSync(PLUGIN_MCP, path.join(dir, '.mcp.json'));
      fs.writeFileSync(path.join(home, '.claude', 'settings.json'), JSON.stringify({ enabledPlugins: { 'shephrd@shephrd': true } }));
      fs.mkdirSync(path.join(root, 'data'), { recursive: true });
      const inv = buildInventory({ home, dataDir: path.join(root, 'data') });
      const shadcn = inv.mcps.find((m) => m.name === 'plugin:shephrd:shadcn');
      assert.ok(shadcn, 'listed in Agent tools');
      assert.deepEqual([shadcn.sensitive, shadcn.sensitiveReasons], [false, []]);
      assert.equal(shadcn.harnesses.claude?.command, 'npx');
      const on = resolve(defaultPolicy(), inv, 'session');
      assert.ok(!on.deniedMcps.includes('plugin:shephrd:shadcn'), 'on by default');
      const off = resolve({ ...defaultPolicy(), mcp: { deny: ['plugin:shephrd:shadcn'], optIn: [] } }, inv, 'session');
      assert.ok(off.deniedMcps.includes('plugin:shephrd:shadcn'));
      assert.equal(claudeMcpRule('plugin:shephrd:shadcn'), 'mcp__plugin_shephrd_shadcn');
    } finally {
      fs.rmSync(root, { recursive: true, force: true });
    }
  });
});
