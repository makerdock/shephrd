import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { describe, it } from 'node:test';
import type { WorkspaceCapabilityPolicy } from '@shephrd/shared';
import { codexMirror, codexMirrorNotes, looksSecret, mirrorCandidates, tomlArray, tomlString } from './codex-mirror.ts';
import { buildInventory } from './inventory.ts';
import { sessionLaunchArgs } from './launch.ts';
import { resolve } from './policy.ts';
import { getAgentCapabilities } from './status.ts';

/**
 * The Codex mirror over a fixture HOME: secret-free Claude user servers become exact `-c` args; env, headers, a URL
 * query, a token-like arg, a denied or sensitive-not-opted-in server, `shephrd`, a plugin's server and a project server
 * never do; and no fake secret reaches the args, the published capabilities, the notes or anything logged.
 */

const SECRETS = [
  'fake-mirror-env-value-1a2b3c',
  'fake-mirror-header-value-4d5e6f',
  'fake-mirror-query-value-7g8h9i',
  'ghp_FAKEmirrorTOKEN000000000000000000',
  'Zx9Qw2Er7Ty4Ui1Op6As3Df8Gh5Jk0Lz',
  'fake-mirror-flag-value-0j1k2l',
  'fake-mirror-project-value-3m4n5o',
];

function write(file: string, text: string): void {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, text);
}

function fixture() {
  const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'shephrd-mirror-')));
  const home = path.join(root, 'home');
  const dataDir = path.join(root, 'data');
  const repo = path.join(root, 'repo');
  fs.mkdirSync(dataDir, { recursive: true });
  write(
    path.join(home, '.claude.json'),
    JSON.stringify({
      oauthAccount: { accessToken: 'fake-mirror-oauth-never-read' },
      mcpServers: {
        // Mirrored.
        context7: { type: 'stdio', command: 'npx', args: ['-y', '@upstash/context7-mcp@latest'] },
        quoted: { command: '/opt/my "tools"/run\\it', args: ['a b', 'line\nbreak', 'tab\there'] },
        docs: { type: 'http', url: 'https://docs.example.com/mcp' },
        bare: { command: 'uvx' },
        // Holds secrets.
        envy: { type: 'stdio', command: 'node', args: ['server.js'], env: { KEY: SECRETS[0] } },
        headed: { type: 'http', url: 'https://headed.example.com/mcp', headers: { Authorization: SECRETS[1] } },
        queried: { type: 'http', url: `https://q.example.com/mcp?key=${SECRETS[2]}` },
        // Token-like args.
        typed: { command: 'npx', args: ['-y', 'pkg', SECRETS[3]] },
        entropic: { command: 'npx', args: ['-y', 'pkg', SECRETS[4]] },
        flagged: { command: 'npx', args: ['--api-key', SECRETS[5]] },
        // Not plain stdio/http.
        streamy: { type: 'sse', url: 'https://sse.example.com/sse' },
        // Policy: denied, and sensitive (external-write) not opted in.
        blocked: { command: 'npx', args: ['blocked-mcp'] },
        linear: { command: 'npx', args: ['linear-mcp'] },
        // Never mirrored.
        shephrd: { type: 'http', url: 'http://127.0.0.1:4848/mcp' },
        'has.dot': { command: 'npx' },
        // Codex already has it.
        figma: { type: 'http', url: 'https://figma.example/mcp' },
        // Off in Claude.
        sleepy: { command: 'npx', disabled: true },
      },
      projects: { [repo]: { mcpServers: { 'proj-tool': { command: 'node', args: [SECRETS[6]] } } } },
    }),
  );
  write(path.join(home, '.claude', 'settings.json'), JSON.stringify({ enabledPlugins: { 'shephrd@mk': true } }));
  write(path.join(home, '.claude', 'plugins', 'cache', 'mk', 'shephrd', '1.0.0', '.mcp.json'), JSON.stringify({ mcpServers: { plug: { command: 'npx' } } }));
  write(path.join(home, '.codex', 'config.toml'), ['[mcp_servers.figma]', 'url = "https://figma.example/mcp"', '[mcp_servers.railway]', 'command = "npx"', ''].join('\n'));
  write(path.join(repo, '.mcp.json'), JSON.stringify({ mcpServers: { 'repo-tool': { command: 'node' } } }));
  return { home, dataDir, repo };
}

const policy: WorkspaceCapabilityPolicy = { mcp: { deny: ['blocked'], optIn: ['envy', 'headed', 'queried'] }, skills: { deny: [] } };

/** Run `fn`, capturing everything written to the console, so a test can show nothing secret was logged. */
function captureConsole<T>(fn: () => T): { value: T; logged: string } {
  const lines: string[] = [];
  const names = ['log', 'info', 'warn', 'error', 'debug'] as const;
  const saved = names.map((n) => console[n]);
  for (const n of names) console[n] = (...a: unknown[]) => void lines.push(a.map(String).join(' '));
  try {
    return { value: fn(), logged: lines.join('\n') };
  } finally {
    names.forEach((n, i) => (console[n] = saved[i]!));
  }
}

describe('Codex mirror at launch', () => {
  it('mirrors secret-free stdio and http servers with exact -c args, after the disable flags', () => {
    const f = fixture();
    const { value: args, logged } = captureConsole(() =>
      sessionLaunchArgs('codex', 'wMir', { cwd: f.repo, dataDir: f.dataDir, inventory: { home: f.home, dataDir: f.dataDir }, policy, paneId: 'pm1', now: 9 }),
    );
    assert.deepEqual(args, [
      // Disable flags first: figma is external-write and not opted in.
      '-c',
      'mcp_servers.figma.enabled=false',
      '-c',
      'mcp_servers.railway.enabled=false',
      // The mirror, by name.
      '-c',
      'mcp_servers.bare.command="uvx"',
      '-c',
      'mcp_servers.context7.command="npx"',
      '-c',
      'mcp_servers.context7.args=["-y", "@upstash/context7-mcp@latest"]',
      '-c',
      'mcp_servers.docs.url="https://docs.example.com/mcp"',
      '-c',
      'mcp_servers.quoted.command="/opt/my \\"tools\\"/run\\\\it"',
      '-c',
      'mcp_servers.quoted.args=["a b", "line\\nbreak", "tab\\there"]',
    ]);
    const all = args.join('\n') + '\n' + logged + '\n' + JSON.stringify(getAgentCapabilities('pm1'));
    for (const s of SECRETS) assert.ok(!all.includes(s), `leaks ${s}`);
    assert.ok(!all.includes('fake-mirror-oauth-never-read'));
    assert.equal(logged, '', 'the mirror logs nothing');
    assert.equal(fs.existsSync(path.join(f.dataDir, 'capabilities')), false, 'no file is written for Codex');

    // The published Session shows the mirrored servers as configured, and names the skipped ones (reasons only).
    const cap = getAgentCapabilities('pm1');
    const configured = cap?.mcps.filter((m) => m.status === 'configured').map((m) => m.name);
    assert.deepEqual(configured, ['bare', 'context7', 'docs', 'quoted']);
    assert.deepEqual(
      cap?.pluginErrors.map((e) => e.split(':')[0]),
      ['entropic', 'envy', 'flagged', 'headed', 'queried', 'streamy', 'typed'],
    );
    assert.ok(cap?.pluginErrors.every((e) => e.endsWith('add it with `codex mcp add`')));
  });

  it('never mirrors denied, sensitive-not-opted-in, shephrd, plugin, project, disabled, Codex-present or unquotable servers', () => {
    const f = fixture();
    const inventory = buildInventory({ home: f.home, dataDir: f.dataDir, projectDirs: [f.repo] });
    const candidates = mirrorCandidates(inventory, resolve(policy, inventory, 'session'));
    for (const n of ['blocked', 'linear', 'shephrd', 'plugin:shephrd:plug', 'proj-tool', 'repo-tool', 'sleepy', 'figma', 'has.dot']) {
      assert.ok(!candidates.includes(n), `${n} is not a candidate`);
    }
    // Without the opt-ins, the holds-secrets servers are denied as sensitive and are not even candidates.
    const strict = mirrorCandidates(inventory, resolve({ mcp: { deny: [], optIn: [] }, skills: { deny: [] } }, inventory, 'session'));
    for (const n of ['envy', 'headed', 'queried']) assert.ok(!strict.includes(n));
    // Opting linear in makes it a candidate, and it mirrors (its config holds no secret).
    const opted = resolve({ mcp: { deny: [], optIn: ['linear'] }, skills: { deny: [] } }, inventory, 'session');
    assert.ok(mirrorCandidates(inventory, opted).includes('linear'));
  });

  it('a Workspace with no mirror candidates gets exactly the disable flags', () => {
    const f = fixture();
    const deny = ['blocked', 'bare', 'context7', 'docs', 'quoted'];
    const args = sessionLaunchArgs('codex', 'wMir2', { dataDir: f.dataDir, inventory: { home: f.home, dataDir: f.dataDir }, policy: { ...policy, mcp: { ...policy.mcp, deny } } });
    assert.deepEqual(args, ['-c', 'mcp_servers.figma.enabled=false', '-c', 'mcp_servers.railway.enabled=false']);
  });

  it('Claude, Devin and OpenCode launches get no mirror', () => {
    const f = fixture();
    const opts = { cwd: f.repo, dataDir: f.dataDir, inventory: { home: f.home, dataDir: f.dataDir }, policy };
    for (const kind of ['claude', 'devin', 'opencode']) {
      assert.ok(!sessionLaunchArgs(kind, 'wMir3', opts).some((a) => a.includes('.command=') || a.includes('.url=')), kind);
    }
  });

  it('a missing ~/.claude.json mirrors nothing', () => {
    const f = fixture();
    const inventory = buildInventory({ home: f.home, dataDir: f.dataDir });
    fs.rmSync(path.join(f.home, '.claude.json'));
    const args = sessionLaunchArgs('codex', 'wMir4', { dataDir: f.dataDir, inventory: { home: f.home, dataDir: f.dataDir }, policy });
    assert.ok(!args.some((a) => a.includes('.command=') || a.includes('.url=')));
    assert.ok(inventory.mcps.length > 0);
  });
});

describe('codexMirror (pure)', () => {
  const skip = (entry: unknown) => codexMirror(['x'], { x: entry });

  it('env, headers, a URL query, credentials or a fragment → holds-secrets, nothing in args', () => {
    for (const entry of [
      { command: 'npx', env: { A: 'b' } },
      { type: 'http', url: 'https://a.example/mcp', headers: { H: 'v' } },
      { type: 'http', url: 'https://a.example/mcp?k=v' },
      { type: 'http', url: 'https://user:pw@a.example/mcp' },
      { type: 'http', url: 'https://a.example/mcp#frag' },
    ]) {
      const r = skip(entry);
      assert.deepEqual(r.args, [], JSON.stringify(entry));
      assert.deepEqual(r.skipped, [{ name: 'x', reason: 'holds-secrets' }]);
    }
  });

  it('a token-like arg, command or URL path → token-like-arg', () => {
    for (const entry of [
      { command: 'npx', args: ['--token', 'abc'] },
      { command: 'npx', args: ['SECRET=abc'] },
      { command: 'npx', args: ['Authorization: Bearer abcdefgh123'] },
      { command: 'npx', args: ['sk-ant-api03-FAKEFAKEFAKEFAKEFAKE'] },
      { command: 'npx', args: ['0123456789abcdef0123456789abcdef'] },
      { command: 'npx', args: ['--password=hunter2'] },
      { command: 'API_KEY=x npx' },
      { type: 'http', url: 'https://hooks.example.com/T00/B00/Zx9Qw2Er7Ty4Ui1Op6As3Df8' },
    ]) {
      const r = skip(entry);
      assert.deepEqual(r.args, [], JSON.stringify(entry));
      assert.deepEqual(r.skipped, [{ name: 'x', reason: 'token-like-arg' }], JSON.stringify(entry));
    }
  });

  it('sse, an unknown type or key, a non-string arg, or a missing entry → unsupported', () => {
    for (const entry of [{ type: 'sse', url: 'https://a.example/sse' }, { type: 'ws', url: 'wss://a' }, { command: 'npx', oauth: {} }, { command: 'npx', args: [1] }, { command: '' }, 'npx']) {
      assert.deepEqual(skip(entry).skipped, [{ name: 'x', reason: 'unsupported' }], JSON.stringify(entry));
    }
    assert.deepEqual(codexMirror(['gone'], {}).skipped, [{ name: 'gone', reason: 'unsupported' }]);
    assert.deepEqual(codexMirror(['x'], null).skipped, [{ name: 'x', reason: 'unsupported' }]);
  });

  it('never emits a -c path for a name that needs quoting, shephrd or a plugin server', () => {
    const r = codexMirror(['my server', 'a.b', 'shephrd', 'plugin:p:s'], { 'my server': { command: 'npx' }, 'a.b': { command: 'npx' }, shephrd: { command: 'npx' }, 'plugin:p:s': { command: 'npx' } });
    assert.deepEqual(r, { args: [], mirrored: [], skipped: [] });
  });

  it('empty env/headers are not secrets', () => {
    assert.deepEqual(codexMirror(['x'], { x: { command: 'npx', args: [], env: {}, headers: {} } }).args, ['-c', 'mcp_servers.x.command="npx"']);
  });
});

describe('TOML values', () => {
  it('escapes quotes, backslashes and control characters', () => {
    assert.equal(tomlString('plain'), '"plain"');
    assert.equal(tomlString('a"b\\c'), '"a\\"b\\\\c"');
    assert.equal(tomlString('\n\t\r\b\f\u0001\u007f'), '"\\n\\t\\r\\b\\f\\u0001\\u007f"');
    assert.equal(tomlString('ünï 😀'), '"ünï 😀"');
    assert.equal(tomlArray([]), '[]');
    assert.equal(tomlArray(['a', 'b c']), '["a", "b c"]');
  });
});

describe('looksSecret', () => {
  it('passes ordinary commands and package args', () => {
    for (const s of ['npx', '-y', '@modelcontextprotocol/server-filesystem', '@upstash/context7-mcp@latest', '/Users/me/code/mcp/server.js', '--stdio', 'mcp-remote', 'https://mcp.example.com/mcp', 'chrome-devtools-mcp@latest']) {
      assert.equal(looksSecret(s), false, s);
    }
  });
});

describe('drift notes', () => {
  it("name each Claude user server Codex lacks that holds secrets, with no value from its config", () => {
    const f = fixture();
    const notes = codexMirrorNotes(buildInventory({ home: f.home, dataDir: f.dataDir, projectDirs: [f.repo] }));
    assert.deepEqual(
      notes.map((n) => n.split(':')[0]),
      ['envy', 'headed', 'queried'],
    );
    assert.ok(notes.every((n) => n.includes('`codex mcp add`')));
    for (const s of SECRETS) assert.ok(!notes.join('\n').includes(s));
  });
});
