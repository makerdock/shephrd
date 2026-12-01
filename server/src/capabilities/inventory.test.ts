import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { beforeEach, describe, it } from 'node:test';
import type { CapabilityInventory } from '@shephrd/shared';
import { buildInventory, capabilityInventory, clearInventoryCache, codexServers, commandName } from './inventory.ts';
import { DEFAULT_EXTERNAL_WRITE, DEFAULT_PRIVATE_DATA, SENSITIVE_FILE, classify, sensitiveKeys, sensitiveLists } from './sensitive.ts';

/**
 * The capability inventory over a fixture HOME (Claude, Codex and Devin configs with fake secrets in env, headers, args
 * and URL query strings), and the sensitive classification. Every fixture value below is fake; the inventory's JSON is
 * grepped for each one and must contain none.
 */

/** Every secret-ish value the fixtures carry. None may appear in the serialised inventory. */
const SECRETS = {
  claudeEnv: 'fake-claude-env-value-1a2b3c',
  claudeHeader: 'Bearer fake-claude-header-4d5e6f',
  claudeArg: 'fake-claude-arg-token-7g8h9i',
  claudeQuery: 'fake-claude-query-token-j1k2l3',
  claudeOauth: 'fake-claude-oauth-m4n5o6',
  claudeProjectEnv: 'fake-claude-project-env-p7q8r9',
  claudeArgPath: '/fixture/private/path/server.js',
  pluginHeader: 'fake-plugin-header-s1t2u3',
  repoEnv: 'fake-repo-env-v4w5x6',
  codexEnv: 'fake-codex-env-y7z8a9',
  codexHeader: 'fake-codex-header-b1c2d3',
  codexArg: 'fake-codex-arg-e4f5g6',
  codexQuery: 'fake-codex-query-h7i8j9',
  codexMulti: 'fake-codex-multiline-k1l2m3',
  codexBearerVar: 'FAKE_CODEX_BEARER_VAR_N4O5',
  codexCmdPath: '/fixture/codex/private/bin',
  devinEnv: 'fake-devin-env-p6q7r8',
  devinHeader: 'fake-devin-header-s9t1u2',
  devinArg: 'fake-devin-arg-v3w4x5',
  devinQuery: 'fake-devin-query-y6z7a8',
};

function write(file: string, text: string): void {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, text);
}
const skill = (dir: string, name: string) => write(path.join(dir, name, 'SKILL.md'), `---\nname: ${name}\n---\n`);

function fixture(): { home: string; dataDir: string; repo: string } {
  const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'shephrd-capabilities-')));
  const home = path.join(root, 'home');
  const dataDir = path.join(root, 'data');
  const repo = path.join(root, 'repo');
  fs.mkdirSync(dataDir, { recursive: true });

  // Claude: user + per-project servers in ~/.claude.json, next to keys that must never be read out.
  write(
    path.join(home, '.claude.json'),
    JSON.stringify({
      oauthAccount: { accessToken: SECRETS.claudeOauth },
      history: [{ display: SECRETS.claudeOauth }],
      mcpServers: {
        moneta: { type: 'stdio', command: '/usr/local/bin/moneta-mcp', args: [SECRETS.claudeArg], env: { MONETA_KEY: SECRETS.claudeEnv } },
        gbrain: { type: 'http', url: 'https://gbrain.example.test/mcp', headers: { Authorization: SECRETS.claudeHeader } },
        figma: { type: 'http', url: `https://figma.example.test/mcp?token=${SECRETS.claudeQuery}` },
        plain: { command: 'node', args: [SECRETS.claudeArgPath] },
        joined: { command: `npx -y some-pkg --token ${SECRETS.claudeArg}` },
        off: { type: 'sse', url: 'https://off.example.test/sse', disabled: true },
      },
      projects: {
        '/fixture/project-a': {
          allowedTools: [],
          history: [{ display: SECRETS.claudeOauth }],
          mcpServers: { 'proj-tool': { command: 'uvx', args: ['proj-tool'], env: { K: SECRETS.claudeProjectEnv } } },
        },
        '/fixture/project-b': { mcpServers: {} },
      },
    }),
  );
  write(
    path.join(home, '.claude', 'settings.json'),
    JSON.stringify({ enabledPlugins: { 'shephrd@local': true, 'vercel@market': true, 'off-plugin@market': false } }),
  );
  // One plugin through installed_plugins.json, one only in the cache.
  const shephrdRoot = path.join(home, 'installs', 'shephrd');
  write(
    path.join(home, '.claude', 'plugins', 'installed_plugins.json'),
    JSON.stringify({ version: 2, plugins: { 'shephrd@local': [{ scope: 'user', installPath: shephrdRoot }] } }),
  );
  write(path.join(shephrdRoot, '.mcp.json'), JSON.stringify({ shephrd: { command: 'node', args: ['${CLAUDE_PLUGIN_ROOT}/x.js'] } }));
  skill(path.join(shephrdRoot, 'skills'), 'shephrd-project');
  const vercelRoot = path.join(home, '.claude', 'plugins', 'cache', 'market', 'vercel', '1.0.0');
  write(
    path.join(vercelRoot, '.mcp.json'),
    JSON.stringify({ mcpServers: { vercel: { type: 'http', url: 'https://mcp.vercel.example.test', headers: { 'X-Key': SECRETS.pluginHeader } } } }),
  );
  skill(path.join(vercelRoot, 'skills'), 'deploy');
  const offRoot = path.join(home, '.claude', 'plugins', 'cache', 'market', 'off-plugin', '1.0.0');
  write(path.join(offRoot, '.mcp.json'), JSON.stringify({ hidden: { command: 'node' } }));
  skill(path.join(offRoot, 'skills'), 'hidden-skill');
  skill(path.join(home, '.claude', 'skills'), 'fleet-task');
  skill(path.join(home, '.claude', 'skills'), 'browse');
  write(path.join(home, '.claude', 'skills', 'not-a-skill', 'README.md'), 'no SKILL.md here');
  skill(path.join(home, '.claude', 'skills'), '.hidden');

  // A repo with its own .mcp.json and skills.
  write(path.join(repo, '.mcp.json'), JSON.stringify({ mcpServers: { 'repo-tool': { command: 'bunx', env: { R: SECRETS.repoEnv } } } }));
  skill(path.join(repo, '.claude', 'skills'), 'repo-skill');

  // Codex: tables, sub-tables, inline tables, a multi-line string and a multi-line array with table-looking lines.
  write(
    path.join(home, '.codex', 'config.toml'),
    [
      'model = "gpt-x"',
      '',
      '[agents.explorer]',
      'description = "not a server"',
      '',
      '[mcp_servers.railway]',
      `command = "${SECRETS.codexCmdPath}/railway"`,
      `args = ["mcp", "--token", "${SECRETS.codexArg}"]`,
      '',
      '[mcp_servers.railway.env]',
      `RAILWAY_TOKEN = "${SECRETS.codexEnv}"`,
      '',
      '[mcp_servers.apify]',
      `url = "https://mcp.apify.example.test/?token=${SECRETS.codexQuery}"`,
      '',
      '[mcp_servers."linear-server"]',
      'url = "https://mcp.linear.example.test/mcp"',
      `bearer_token_env_var = "${SECRETS.codexBearerVar}"`,
      'enabled = false',
      '',
      '[mcp_servers.headers]',
      'url = "https://headers.example.test/mcp"',
      `http_headers = { "X-Api-Key" = "${SECRETS.codexHeader}" }`,
      '',
      '[mcp_servers.shell]',
      "command = 'sh'",
      'args = [',
      '  "-lc",',
      `  "[mcp_servers.fake] TOKEN=${SECRETS.codexArg} run",`,
      ']',
      'description = """',
      `[mcp_servers.inside_string] ${SECRETS.codexMulti}`,
      '"""',
      'env = {}',
      '',
      '[mcp_servers.clean]',
      'command = "npx"',
      '# [mcp_servers.commented]',
      '',
      '[features]',
      'x = true',
    ].join('\n'),
  );
  skill(path.join(home, '.codex', 'skills'), 'codex-only');
  skill(path.join(home, '.codex', 'skills'), '.system');
  skill(path.join(home, '.agents', 'skills'), 'shared-skill');

  // Devin.
  write(
    path.join(home, '.config', 'devin', 'mcp_config.json'),
    JSON.stringify({
      mcpServers: {
        cua: { command: '/fixture/cua/bin/cua-mcp', args: [SECRETS.devinArg], env: { CUA: SECRETS.devinEnv } },
        wonder: { type: 'http', url: `https://wonder.example.test/mcp?key=${SECRETS.devinQuery}`, headers: { A: SECRETS.devinHeader } },
        shephrd: { command: 'node', args: ['x.js'] },
      },
    }),
  );
  skill(path.join(home, '.config', 'devin', 'skills'), 'devin-only');
  skill(path.join(home, '.config', 'cognition', 'skills'), 'cognition-skill');
  return { home, dataDir, repo };
}

const mcp = (inv: CapabilityInventory, name: string) => {
  const m = inv.mcps.find((x) => x.name === name);
  assert.ok(m, `${name} in the inventory`);
  return m;
};
const skillOf = (inv: CapabilityInventory, name: string) => inv.skills.find((x) => x.name === name);

describe('capability inventory', () => {
  let fx: ReturnType<typeof fixture>;
  let inv: CapabilityInventory;
  beforeEach(() => {
    clearInventoryCache();
    fx = fixture();
    inv = buildInventory({ home: fx.home, dataDir: fx.dataDir, projectDirs: [fx.repo], now: () => 42 });
  });

  it('carries no fixture secret, arg, path or query value anywhere in its JSON', () => {
    const json = JSON.stringify(inv);
    for (const [label, value] of Object.entries(SECRETS)) {
      assert.equal(json.includes(value), false, `${label} leaked into the inventory`);
    }
    // The bare token parts too, in case a prefix (Bearer, token=) was stripped and the rest kept.
    for (const bit of ['fake-', 'FAKE_', '/fixture/', 'token=', 'key=', 'example.test', '--token']) {
      assert.equal(json.includes(bit), false, `${bit} leaked into the inventory`);
    }
    assert.deepEqual(inv.errors, []);
    assert.equal(inv.builtAt, 42);
  });

  it('reads Claude user, project, plugin and repo servers with transport, scope and command basename only', () => {
    assert.deepEqual(mcp(inv, 'moneta').harnesses.claude, { present: true, enabled: true, scope: 'user', transport: 'stdio', command: 'moneta-mcp' });
    assert.deepEqual(mcp(inv, 'gbrain').harnesses.claude, { present: true, enabled: true, scope: 'user', transport: 'http', command: null });
    assert.equal(mcp(inv, 'plain').harnesses.claude?.command, 'node');
    assert.equal(mcp(inv, 'joined').harnesses.claude?.command, 'npx');
    assert.deepEqual(mcp(inv, 'off').harnesses.claude, { present: true, enabled: false, scope: 'user', transport: 'sse', command: null });
    assert.equal(mcp(inv, 'proj-tool').harnesses.claude?.scope, 'project');
    assert.equal(mcp(inv, 'repo-tool').harnesses.claude?.scope, 'project');
    assert.deepEqual(mcp(inv, 'plugin:shephrd:shephrd').harnesses.claude, { present: true, enabled: true, scope: 'plugin', transport: 'stdio', command: 'node' });
    assert.equal(mcp(inv, 'plugin:vercel:vercel').harnesses.claude?.transport, 'http');
    assert.equal(inv.mcps.some((m) => m.name.includes('hidden')), false, 'a plugin switched off in enabledPlugins is not read');
  });

  it('reads Codex [mcp_servers.*] tables without being fooled by strings, arrays or comments', () => {
    const names = inv.mcps.filter((m) => m.harnesses.codex).map((m) => m.name);
    assert.deepEqual(names.sort(), ['apify', 'clean', 'headers', 'linear-server', 'railway', 'shell']);
    assert.deepEqual(mcp(inv, 'railway').harnesses.codex, { present: true, enabled: true, scope: 'user', transport: 'stdio', command: 'railway' });
    assert.equal(mcp(inv, 'apify').harnesses.codex?.transport, 'http');
    assert.equal(mcp(inv, 'linear-server').harnesses.codex?.enabled, false);
    assert.equal(mcp(inv, 'shell').harnesses.codex?.command, 'sh');
    assert.equal(mcp(inv, 'clean').harnesses.codex?.command, 'npx');
  });

  it('keeps routing-only forwarded variables available without exempting credentials or headers', () => {
    const parse = (extra: string) => codexServers('[mcp_servers.shephrd]\ncommand = "node"\n' + extra)[0]?.holdsSecrets;
    assert.equal(parse('env_vars = ["HERDR_PANE_ID", "SHEPHRD_PORT", "SHEPHRD_CLOUD"]'), false);
    assert.equal(parse('env_vars = ["HERDR_PANE_ID", "API_TOKEN"]'), true);
    assert.equal(parse('env_vars = ["HERDR_PANE_ID"]\nhttp_headers = { Authorization = "secret" }'), true);
    assert.equal(parse('env_vars = [\n"HERDR_PANE_ID",\n"API_TOKEN"\n]'), true);
  });

  it('reads Devin servers', () => {
    assert.deepEqual(mcp(inv, 'cua').harnesses.devin, { present: true, enabled: true, scope: 'user', transport: 'stdio', command: 'cua-mcp' });
    assert.equal(mcp(inv, 'wonder').harnesses.devin?.transport, 'http');
    assert.equal(mcp(inv, 'shephrd').harnesses.devin?.command, 'node');
  });

  it('marks holds-secrets from env, headers, a URL query string and Codex secret keys, never from a clean config', () => {
    for (const name of ['moneta', 'gbrain', 'figma', 'proj-tool', 'repo-tool', 'plugin:vercel:vercel', 'railway', 'apify', 'linear-server', 'headers', 'cua', 'wonder']) {
      assert.ok(mcp(inv, name).sensitiveReasons.includes('holds-secrets'), `${name} holds secrets`);
    }
    for (const name of ['plain', 'joined', 'off', 'clean', 'shell', 'shephrd', 'plugin:shephrd:shephrd']) {
      assert.equal(mcp(inv, name).sensitiveReasons.includes('holds-secrets'), false, `${name} holds no secrets`);
    }
    assert.deepEqual(mcp(inv, 'plain'), { name: 'plain', harnesses: mcp(inv, 'plain').harnesses, sensitive: false, sensitiveReasons: [] });
  });

  it('classifies by the default lists, across harnesses and plugin names', () => {
    assert.deepEqual(mcp(inv, 'moneta').sensitiveReasons, ['private-data', 'holds-secrets']);
    assert.deepEqual(mcp(inv, 'cua').sensitiveReasons, ['private-data', 'holds-secrets']);
    assert.deepEqual(mcp(inv, 'figma').sensitiveReasons, ['external-write', 'holds-secrets']);
    assert.deepEqual(mcp(inv, 'plugin:vercel:vercel').sensitiveReasons, ['external-write', 'holds-secrets']);
    assert.ok(mcp(inv, 'railway').sensitive);
  });

  it('lists skills per harness with scope, plugin skills as plugin:skill, ~/.agents/skills for Codex and Devin', () => {
    assert.deepEqual(skillOf(inv, 'fleet-task')?.harnesses, { claude: 'user' });
    assert.deepEqual(skillOf(inv, 'shephrd:shephrd-project')?.harnesses, { claude: 'plugin' });
    assert.deepEqual(skillOf(inv, 'vercel:deploy')?.harnesses, { claude: 'plugin' });
    assert.deepEqual(skillOf(inv, 'repo-skill')?.harnesses, { claude: 'project' });
    assert.deepEqual(skillOf(inv, 'codex-only')?.harnesses, { codex: 'user' });
    assert.deepEqual(skillOf(inv, 'shared-skill')?.harnesses, { codex: 'user', devin: 'user' });
    assert.deepEqual(skillOf(inv, 'devin-only')?.harnesses, { devin: 'user' });
    assert.deepEqual(skillOf(inv, 'cognition-skill')?.harnesses, { devin: 'user' });
    for (const missing of ['not-a-skill', '.hidden', '.system', 'off-plugin:hidden-skill']) assert.equal(skillOf(inv, missing), undefined, missing);
  });

  it('reports unreadable configs in words, without their contents', () => {
    write(path.join(fx.home, '.claude.json'), `{"mcpServers": {"x": "${SECRETS.claudeEnv}"`);
    write(path.join(fx.home, '.config', 'devin', 'mcp_config.json'), `not json ${SECRETS.devinEnv}`);
    const bad = buildInventory({ home: fx.home, dataDir: fx.dataDir });
    assert.deepEqual(bad.errors, ['~/.claude.json: not valid JSON', '~/.config/devin/mcp_config.json: not valid JSON']);
    assert.equal(JSON.stringify(bad).includes('fake-'), false);
    assert.ok(mcp(bad, 'railway'), 'the other harnesses still read');
  });

  it('an empty HOME gives an empty inventory and no errors', () => {
    const empty = fs.mkdtempSync(path.join(os.tmpdir(), 'shephrd-capabilities-empty-'));
    assert.deepEqual(buildInventory({ home: empty, dataDir: empty, now: () => 1 }), { mcps: [], skills: [], errors: [], builtAt: 1 });
  });

  it('caches by mtime: unchanged files reuse the inventory, a touched config or skill folder rebuilds it', () => {
    let t = 100;
    const opts = { home: fx.home, dataDir: fx.dataDir, now: () => t++ };
    const a = capabilityInventory(opts);
    assert.equal(capabilityInventory(opts), a);
    // A new skill changes its folder's mtime.
    skill(path.join(fx.home, '.claude', 'skills'), 'new-skill');
    fs.utimesSync(path.join(fx.home, '.claude', 'skills'), new Date(), new Date(Date.now() + 5000));
    const b = capabilityInventory(opts);
    assert.notEqual(b, a);
    assert.ok(skillOf(b, 'new-skill'));
    // A new Devin server.
    const devin = path.join(fx.home, '.config', 'devin', 'mcp_config.json');
    write(devin, JSON.stringify({ mcpServers: { granola: { type: 'http', url: 'https://g.example.test' } } }));
    fs.utimesSync(devin, new Date(), new Date(Date.now() + 10_000));
    const c = capabilityInventory(opts);
    assert.deepEqual(mcp(c, 'granola').sensitiveReasons, ['private-data']);
    assert.equal(c.mcps.some((m) => m.name === 'cua'), false);
    // The sensitive override file counts as a source too, even before it exists.
    write(path.join(fx.dataDir, SENSITIVE_FILE), JSON.stringify({ 'not-sensitive': ['granola'] }));
    fs.utimesSync(path.join(fx.dataDir, SENSITIVE_FILE), new Date(), new Date(Date.now() + 15_000));
    assert.equal(mcp(capabilityInventory(opts), 'granola').sensitive, false);
  });
});

describe('codexServers / commandName', () => {
  it('handles dotted keys, quoted table names and array tables', () => {
    const s = codexServers(
      [
        '[mcp_servers."my server"]',
        'command = "uvx"',
        'env.TOKEN = "x"',
        '[mcp_servers.inline]',
        'env = { A = "b" }',
        '[[mcp_servers.weird]]',
        'url = "https://w.example.test"',
      ].join('\n'),
    );
    assert.deepEqual(
      s.map((x) => [x.name, x.transport, x.holdsSecrets]),
      [
        ['my server', 'stdio', true],
        ['inline', 'unknown', true],
        ['weird', 'http', false],
      ],
    );
  });

  it('keeps the program name only', () => {
    assert.equal(commandName('/opt/homebrew/bin/uvx'), 'uvx');
    assert.equal(commandName('npx -y @scope/pkg'), 'npx');
    assert.equal(commandName('node /private/server.js --key abc'), 'node');
    assert.equal(commandName('railway mcp'), 'railway');
    assert.equal(commandName('${CLAUDE_PLUGIN_ROOT}/bin/server'), 'server');
    assert.equal(commandName('ghp_abcdefghijklmnopqrstuvwxyz0123456789'), null);
    assert.equal(commandName(''), null);
    assert.equal(commandName(42), null);
  });
});

describe('sensitive classification', () => {
  const dir = () => fs.mkdtempSync(path.join(os.tmpdir(), 'shephrd-sensitive-'));

  it('private-data for every default private-data name', () => {
    const { lists } = sensitiveLists(dir());
    for (const name of DEFAULT_PRIVATE_DATA) assert.deepEqual(classify(name, false, lists), ['private-data'], name);
  });

  it('external-write for every default external-write name', () => {
    const { lists } = sensitiveLists(dir());
    for (const name of DEFAULT_EXTERNAL_WRITE) assert.deepEqual(classify(name, false, lists), ['external-write'], name);
  });

  it('holds-secrets from the config shape alone, for a name on no list', () => {
    const { lists } = sensitiveLists(dir());
    assert.deepEqual(classify('my-tool', true, lists), ['holds-secrets']);
    assert.deepEqual(classify('my-tool', false, lists), []);
  });

  it('matches plugin and -mcp spellings, case-insensitively', () => {
    const { lists } = sensitiveLists(dir());
    assert.deepEqual(classify('plugin:posthog:posthog', false, lists), ['external-write']);
    assert.deepEqual(classify('plugin:shephrd:linear', false, lists), ['external-write']);
    assert.deepEqual(classify('GitHub-MCP', false, lists), ['external-write']);
    assert.deepEqual(classify('plugin:shephrd:shephrd', false, lists), []);
    assert.deepEqual(sensitiveKeys('plugin:a:b-mcp').sort(), ['a', 'b', 'b-mcp', 'plugin:a:b', 'plugin:a:b-mcp'].sort());
  });

  it('the override file replaces a list, and not-sensitive wins over every reason', () => {
    const d = dir();
    fs.writeFileSync(path.join(d, SENSITIVE_FILE), JSON.stringify({ 'private-data': ['Diary'], 'not-sensitive': ['figma'] }));
    const { lists, error } = sensitiveLists(d);
    assert.equal(error, null);
    assert.deepEqual(classify('diary', false, lists), ['private-data']);
    assert.deepEqual(classify('moneta', false, lists), [], 'the private-data list was replaced');
    assert.deepEqual(classify('linear', false, lists), ['external-write'], 'the external-write default stays');
    assert.deepEqual(classify('figma', true, lists), []);
  });

  it('a broken override file keeps the defaults and says so without quoting it', () => {
    const d = dir();
    fs.writeFileSync(path.join(d, SENSITIVE_FILE), '{"private-data": ["secret-ish-value"');
    const { lists, error } = sensitiveLists(d);
    assert.ok(error?.startsWith(SENSITIVE_FILE));
    assert.equal(error?.includes('secret-ish-value'), false);
    assert.deepEqual(classify('moneta', false, lists), ['private-data']);
  });
});
