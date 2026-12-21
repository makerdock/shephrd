import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { describe, it } from 'node:test';
import type { WorkspaceCapabilityPolicy } from '@shephrd/shared';
import { claudeLaunch, claudeMcpRule, codexLaunch, mcpJsonServerNames, sessionLaunchArgs, settingsFile } from './launch.ts';
import { getAgentCapabilities } from './status.ts';
import { launchArgs } from '../hierarchy/harness.ts';

/**
 * Session launch enforcement over a fixture HOME (Claude, Codex and a repo `.mcp.json`, fake secrets in env and args):
 * policy → the exact Claude settings file and args, policy → Codex `-c` args, and no Workspace → today's args.
 */

const SECRETS = ['fake-launch-env-value-9z8y7x', 'fake-launch-arg-token-6w5v4u', 'fake-launch-codex-env-3t2s1r', 'fake-launch-repo-env-0q9p8o'];

function write(file: string, text: string): void {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, text);
}

function fixture() {
  const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'shephrd-launch-')));
  const home = path.join(root, 'home');
  const dataDir = path.join(root, 'data');
  const repo = path.join(root, 'repo');
  fs.mkdirSync(dataDir, { recursive: true });
  write(
    path.join(home, '.claude.json'),
    JSON.stringify({
      mcpServers: {
        moneta: { type: 'stdio', command: 'node', args: [SECRETS[1]], env: { MONETA_KEY: SECRETS[0] } },
        figma: { type: 'http', url: 'https://figma.example/mcp' },
        context7: { type: 'http', url: 'https://context7.example/mcp' },
      },
    }),
  );
  write(path.join(home, '.claude', 'settings.json'), JSON.stringify({ enabledPlugins: { 'shephrd@mk': true } }));
  write(path.join(home, '.claude', 'plugins', 'cache', 'mk', 'shephrd', '1.0.0', '.mcp.json'), JSON.stringify({ mcpServers: { shephrd: { type: 'http', url: 'http://127.0.0.1:4848/mcp' } } }));
  write(path.join(home, '.claude', 'skills', 'tidycoder', 'SKILL.md'), '---\nname: tidycoder\n---\n');
  write(path.join(home, '.claude', 'skills', 'fleet-task', 'SKILL.md'), '---\nname: fleet-task\n---\n');
  write(
    path.join(home, '.codex', 'config.toml'),
    [
      '[mcp_servers.linear]',
      'command = "npx"',
      '[mcp_servers.figma]',
      'url = "https://figma.example/mcp"',
      '[mcp_servers.railway]',
      'command = "npx"',
      'enabled = false',
      '[mcp_servers.moneta]',
      'command = "node"',
      '[mcp_servers.moneta.env]',
      `KEY = "${SECRETS[2]}"`,
      '[mcp_servers.context7]',
      'url = "https://context7.example/mcp"',
      '',
    ].join('\n'),
  );
  write(path.join(repo, '.mcp.json'), JSON.stringify({ mcpServers: { 'repo-tool': { command: 'node' }, 'repo-db': { command: 'node', env: { DB_URL: SECRETS[3] } } } }));
  return { home, dataDir, repo };
}

const policy: WorkspaceCapabilityPolicy = { mcp: { deny: ['figma', 'gone-server', 'plugin:shephrd:shephrd'], optIn: [] }, skills: { deny: ['tidycoder', 'shephrd:shephrd-project'] } };

describe('Claude', () => {
  it('derives the tool prefix a deny rule needs, plugin servers included', () => {
    assert.equal(claudeMcpRule('figma'), 'mcp__figma');
    assert.equal(claudeMcpRule('linear-server'), 'mcp__linear-server');
    assert.equal(claudeMcpRule('plugin:shephrd:shephrd'), 'mcp__plugin_shephrd_shephrd');
    assert.equal(claudeMcpRule('plugin:posthog:posthog'), 'mcp__plugin_posthog_posthog');
    assert.equal(claudeMcpRule('claude.ai Gmail'), 'mcp__claude_ai_Gmail');
  });

  it('policy → the exact settings file (0600, names only) and --settings args', () => {
    const f = fixture();
    const args = sessionLaunchArgs('claude', 'w13P', { cwd: f.repo, dataDir: f.dataDir, inventory: { home: f.home, dataDir: f.dataDir }, policy, paneId: 'p1', now: 5 });
    const file = path.join(f.dataDir, 'capabilities', 'w13P.claude.json');
    assert.deepEqual(args, ['--settings', file]);
    const text = fs.readFileSync(file, 'utf8');
    // railway is only in Codex's config, but sensitive in the shared inventory, so Claude denies it too (harmless).
    assert.deepEqual(JSON.parse(text), {
      permissions: {
        deny: ['mcp__figma', 'mcp__gone-server', 'mcp__linear', 'mcp__moneta', 'mcp__plugin_shephrd_shephrd', 'mcp__railway', 'mcp__repo-db', 'Skill(shephrd:shephrd-project)', 'Skill(tidycoder)'],
      },
      enabledMcpjsonServers: ['repo-tool'],
    });
    assert.equal(fs.statSync(file).mode & 0o777, 0o600);
    for (const s of SECRETS) assert.ok(!text.includes(s), `settings file leaks ${s}`);
    assert.ok(!text.includes(f.home), 'settings file names no path');

    // The Session's configured capabilities are published at launch.
    const cap = getAgentCapabilities('p1');
    assert.equal(cap?.source, 'config');
    assert.equal(cap?.harness, 'claude');
    assert.deepEqual(
      cap?.mcps.map((m) => [m.name, m.status, m.sensitive ?? false]),
      [
        ['context7', 'configured', false],
        ['figma', 'denied', false],
        ['moneta', 'denied', true],
        ['plugin:shephrd:shephrd', 'denied', false],
        ['repo-db', 'denied', true],
        ['repo-tool', 'configured', false],
      ],
    );
    assert.deepEqual(
      cap?.skills.map((s) => [s.name, s.enabled]),
      [
        ['fleet-task', true],
        ['tidycoder', false],
      ],
    );
  });

  it('nothing to enforce → no settings file and no args', () => {
    const plan = claudeLaunch({ deniedMcps: [], deniedSkills: [], sensitiveDenied: [] }, [], '/x.json');
    assert.deepEqual(plan, { args: [], settings: null });
  });

  it('a denied .mcp.json server is not approved; names that could smuggle a value are dropped', () => {
    const plan = claudeLaunch({ deniedMcps: ['a'], deniedSkills: ['bad name'], sensitiveDenied: [] }, ['a', 'b', 'x"y'], '/s.json');
    assert.deepEqual(plan.settings, { permissions: { deny: ['mcp__a'] }, enabledMcpjsonServers: ['b'] });
  });

  it("reads only server names from a repo's .mcp.json", () => {
    const f = fixture();
    assert.deepEqual(mcpJsonServerNames(f.repo), ['repo-db', 'repo-tool']);
    assert.deepEqual(mcpJsonServerNames(path.join(f.repo, 'nope')), []);
    assert.deepEqual(mcpJsonServerNames(null), []);
  });

  it('the settings file name is safe for any Workspace id', () => {
    assert.equal(settingsFile('../evil/id', '/d'), path.join('/d', 'capabilities', '___evil_id.claude.json'));
  });
});

describe('Codex', () => {
  it('policy → one -c disable per denied server Codex has and has on', () => {
    const f = fixture();
    const args = sessionLaunchArgs('codex', 'w13P', { cwd: f.repo, dataDir: f.dataDir, inventory: { home: f.home, dataDir: f.dataDir }, policy: { ...policy, mcp: { deny: [...policy.mcp.deny, 'railway'], optIn: [] } }, paneId: 'p2' });
    // figma (denied), linear (sensitive), moneta (sensitive). railway is off in Codex already; gone-server and the
    // plugin server aren't in Codex's config, and an override for them would stop Codex from starting.
    assert.deepEqual(args, ['-c', 'mcp_servers.figma.enabled=false', '-c', 'mcp_servers.linear.enabled=false', '-c', 'mcp_servers.moneta.enabled=false']);
    for (const s of SECRETS) assert.ok(!args.join(' ').includes(s));
    assert.equal(getAgentCapabilities('p2')?.harness, 'codex');
    assert.equal(fs.existsSync(path.join(f.dataDir, 'capabilities')), false, 'no Claude settings file for Codex');
  });

  it('opting a sensitive server in leaves it on', () => {
    const plan = codexLaunch(
      { deniedMcps: [], deniedSkills: [], sensitiveDenied: [] },
      { mcps: [{ name: 'linear', harnesses: { codex: { present: true, enabled: true, scope: 'user', transport: 'stdio', command: 'npx' } }, sensitive: true, sensitiveReasons: ['external-write'] }], skills: [], errors: [], builtAt: 0 },
    );
    assert.deepEqual(plan.args, []);
  });

  it('a name that needs TOML quoting is never put in a -c path', () => {
    const plan = codexLaunch(
      { deniedMcps: ['my.server'], deniedSkills: [], sensitiveDenied: [] },
      { mcps: [{ name: 'my.server', harnesses: { codex: { present: true, enabled: true, scope: 'user', transport: 'stdio', command: 'npx' } }, sensitive: false, sensitiveReasons: [] }], skills: [], errors: [], builtAt: 0 },
    );
    assert.deepEqual(plan.args, []);
  });
});

describe('launchArgs', () => {
  it("no Workspace → today's args, unchanged", () => {
    assert.deepEqual(launchArgs('codex'), ['--no-daemon', '-c', 'check_for_update_on_startup=false', '-c', 'forced_login_method="chatgpt"', '-c', 'model_provider="openai"', '-c', 'features.multi_agent=false', '-c', 'features.multi_agent_v2=false']);
    assert.deepEqual(launchArgs('claude'), []);
    assert.deepEqual(launchArgs('devin'), []);
    assert.deepEqual(launchArgs('opencode'), []);
  });

  it('with a Workspace, Codex keeps its quiet-start flags first; Devin and OpenCode are unchanged', () => {
    const f = fixture();
    const opts = { cwd: f.repo, dataDir: f.dataDir, inventory: { home: f.home, dataDir: f.dataDir }, policy };
    assert.deepEqual(launchArgs('codex', 'w13P', opts).slice(0, 3), ['--no-daemon', '-c', 'check_for_update_on_startup=false']);
    assert.ok(launchArgs('codex', 'w13P', opts).includes('mcp_servers.figma.enabled=false'));
    assert.deepEqual(launchArgs('devin', 'w13P', { ...opts, paneId: 'p3' }), []);
    assert.equal(getAgentCapabilities('p3')?.mcps.some((m) => m.status === 'denied'), false, 'nothing is enforced on Devin, so nothing shows denied');
    assert.deepEqual(launchArgs('opencode', 'w13P', opts), []);
  });
});
