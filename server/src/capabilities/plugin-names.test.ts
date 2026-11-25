import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { beforeEach, describe, it } from 'node:test';
import type { WorkspaceCapabilityPolicy } from '@shephrd/shared';
import { buildInventory, clearInventoryCache } from './inventory.ts';
import { claudeMcpRule, sessionLaunchArgs } from './launch.ts';
import { mcpToolPrefix } from '../workspace-agent/agent.ts';

/**
 * Plugin MCP and skill names, from inventory to the deny rules a Claude Session is launched with, over a fixture HOME
 * shaped like real installs. Claude Code names a plugin by the `name` in its `.claude-plugin/plugin.json`, not by the
 * `enabledPlugins` key: `vercel-plugin@vercel` (manifest `vercel`) exposes `mcp__plugin_vercel_vercel__*` and skills
 * `vercel:<skill>`. Before the fix the inventory said `plugin:vercel-plugin:vercel`, so the deny rule
 * `mcp__plugin_vercel-plugin_vercel` matched nothing and Vercel's tools stayed visible.
 */

function write(file: string, text: string): void {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, text);
}

interface PluginFixture {
  key: string;
  manifest?: unknown;
  servers: string[];
  skills?: string[];
}

/** Real shapes from a live inventory, plus the naming edge cases. */
const PLUGINS: PluginFixture[] = [
  // Plugin key differs from the manifest name (the reported bug).
  { key: 'vercel-plugin@vercel', manifest: { name: 'vercel', version: '0.44.0' }, servers: ['vercel'], skills: ['deploy'] },
  // Plugin name equal to the server name.
  { key: 'posthog@claude-plugins-official', manifest: { name: 'posthog' }, servers: ['posthog'] },
  { key: 'shephrd@shephrd', manifest: { name: 'shephrd' }, servers: ['shephrd', 'composio'], skills: ['shephrd-project'] },
  // Plugin and server names differ, with dashes.
  { key: 'context-tools@market', manifest: { name: 'context-tools' }, servers: ['docs-search-mcp'] },
  // Underscores.
  { key: 'my_tools@market', manifest: { name: 'my_tools' }, servers: ['db_reader'] },
  // No manifest: the key's name.
  { key: 'bare@market', servers: ['bare-server'] },
  // A manifest name that isn't a plain plugin name: ignored, the key's name instead.
  { key: 'odd@market', manifest: { name: 'has space/slash' }, servers: ['odd'] },
];

function fixture() {
  const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'shephrd-plugin-names-')));
  const home = path.join(root, 'home');
  const dataDir = path.join(root, 'data');
  fs.mkdirSync(dataDir, { recursive: true });
  write(path.join(home, '.claude', 'settings.json'), JSON.stringify({ enabledPlugins: Object.fromEntries(PLUGINS.map((p) => [p.key, true])) }));
  const installed: Record<string, unknown[]> = {};
  for (const p of PLUGINS) {
    const [name = '', market = ''] = p.key.split('@');
    const dir = path.join(home, '.claude', 'plugins', 'cache', market, name, '1.0.0');
    installed[p.key] = [{ scope: 'user', installPath: dir }];
    if (p.manifest) write(path.join(dir, '.claude-plugin', 'plugin.json'), JSON.stringify(p.manifest));
    write(path.join(dir, '.mcp.json'), JSON.stringify({ mcpServers: Object.fromEntries(p.servers.map((s) => [s, { type: 'http', url: `https://${s}.invalid` }])) }));
    for (const s of p.skills ?? []) write(path.join(dir, 'skills', s, 'SKILL.md'), `---\nname: ${s}\n---\n`);
  }
  write(path.join(home, '.claude', 'plugins', 'installed_plugins.json'), JSON.stringify({ version: 2, plugins: installed }));
  return { home, dataDir };
}

describe('plugin names', () => {
  beforeEach(() => clearInventoryCache());

  it('the inventory names a plugin by its manifest name, falling back to the enabledPlugins key', () => {
    const f = fixture();
    const inv = buildInventory({ home: f.home, dataDir: f.dataDir, projectDirs: [] });
    const names = inv.mcps.map((m) => m.name).filter((n) => n.startsWith('plugin:')).sort();
    assert.deepEqual(names, [
      'plugin:bare:bare-server',
      'plugin:context-tools:docs-search-mcp',
      'plugin:my_tools:db_reader',
      'plugin:odd:odd',
      'plugin:posthog:posthog',
      'plugin:shephrd:composio',
      'plugin:shephrd:shephrd',
      'plugin:vercel:vercel',
    ]);
    const skills = inv.skills.map((s) => s.name).filter((n) => n.includes(':')).sort();
    assert.deepEqual(skills, ['shephrd:shephrd-project', 'vercel:deploy']);
    assert.deepEqual(inv.errors, []);
  });

  it('deny rules match the tool names Claude Code exposes, for every plugin shape and claude.ai connectors', () => {
    // Left: an inventory name. Right: a real tool name Claude Code exposes for it (from a live Session's tool list).
    const real: [string, string][] = [
      ['plugin:vercel:vercel', 'mcp__plugin_vercel_vercel__authenticate'],
      ['plugin:posthog:posthog', 'mcp__plugin_posthog_posthog__exec'],
      ['plugin:shephrd:shephrd', 'mcp__plugin_shephrd_shephrd__report_to_workspace'],
      ['plugin:shephrd:composio', 'mcp__plugin_shephrd_composio__search'],
      ['plugin:context-tools:docs-search-mcp', 'mcp__plugin_context-tools_docs-search-mcp__query'],
      ['plugin:my_tools:db_reader', 'mcp__plugin_my_tools_db_reader__read'],
      ['claude.ai Gmail', 'mcp__claude_ai_Gmail__authenticate'],
      ['claude.ai Google Calendar', 'mcp__claude_ai_Google_Calendar__authenticate'],
      ['claude.ai Claude Docs', 'mcp__claude_ai_Claude_Docs__batch'],
      ['claude.ai Foo (beta)', 'mcp__claude_ai_Foo_beta__list'],
      ['linear-server', 'mcp__linear-server__list_issues'],
    ];
    for (const [name, tool] of real) {
      const rule = claudeMcpRule(name);
      assert.ok(tool.startsWith(`${rule}__`), `${name}: ${rule} does not match ${tool}`);
      assert.equal(mcpToolPrefix(name), rule, `${name}: the Workspace agent and Sessions disagree`);
    }
  });

  it('a Session with Vercel hidden gets the deny rules Claude Code honours', () => {
    const f = fixture();
    const policy: WorkspaceCapabilityPolicy = { mcp: { deny: ['plugin:vercel:vercel', 'plugin:my_tools:db_reader'], optIn: [] }, skills: { deny: ['vercel:deploy'] } };
    const args = sessionLaunchArgs('claude', 'wTest', { dataDir: f.dataDir, inventory: { home: f.home, dataDir: f.dataDir, projectDirs: [] }, policy });
    assert.equal(args[0], '--settings');
    const settings = JSON.parse(fs.readFileSync(args[1] ?? '', 'utf8'));
    // The policy's denies, plus posthog (sensitive by default, external-write). Vercel is both, and listed once.
    assert.deepEqual(settings.permissions.deny, ['mcp__plugin_my_tools_db_reader', 'mcp__plugin_posthog_posthog', 'mcp__plugin_vercel_vercel', 'Skill(vercel:deploy)']);
  });
});
