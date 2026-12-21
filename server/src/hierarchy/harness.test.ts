import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { firstMessageArgs, launchArgs, trustWorktreeFolder, unattendedArgs, writePromptFile } from './harness.ts';

// Runs under `npm test` (a temp SHEPHRD_DATA_DIR). The trust-seeding tests give the harnesses a temp home through
// CLAUDE_CONFIG_DIR / CODEX_HOME, so the user's real ~/.claude.json and ~/.codex/config.toml are never touched.

const tmp = () => fs.mkdtempSync(path.join(os.tmpdir(), 'harness-test-'));

test('unattendedArgs: the verified non-interactive launch mode per harness', () => {
  assert.deepEqual(unattendedArgs('devin'), ['--respect-workspace-trust', 'false', '--permission-mode', 'dangerous']);
  assert.deepEqual(unattendedArgs('claude', 501), ['--permission-mode', 'bypassPermissions']);
  // Claude Code refuses its bypass as root and exits, so every spawn timed out: root gets `auto`, which runs.
  assert.deepEqual(unattendedArgs('claude', 0), ['--permission-mode', 'auto']);
  assert.deepEqual(unattendedArgs('codex'), ['--dangerously-bypass-approvals-and-sandbox']);
  // OpenCode and anything unknown: no lever — the liveness check is their backstop.
  assert.deepEqual(unattendedArgs('opencode'), []);
  assert.deepEqual(unattendedArgs('gemini'), []);
});

test('firstMessageArgs: Devin takes the file, Claude Code and Codex a one-line pointer, OpenCode nothing', () => {
  const file = '/tmp/shephrd/session-prompts/req_1.md';
  assert.deepEqual(firstMessageArgs('devin', file), ['--prompt-file', file]);
  for (const kind of ['claude', 'codex']) {
    const args = firstMessageArgs(kind, file)!;
    assert.equal(args.length, 1, `${kind}: one positional prompt`);
    assert.ok(args[0]!.includes(file));
    // herdr types the command and rejects control characters: the pointer must be a single line.
    assert.ok(!/[\r\n\t]/.test(args[0]!), `${kind}: no control characters in argv`);
  }
  assert.equal(firstMessageArgs('opencode', file), null);
  assert.equal(firstMessageArgs('gemini', file), null);
});

test('writePromptFile: the brief lands verbatim — spaces, newlines, quotes, metacharacters — at mode 0600', () => {
  const dir = tmp();
  const brief = 'Type: feature. Build "the thing" && don\'t break `main`.\n\nLine two with $vars and a | pipe — verbatim, unquoted.\n';
  const file = writePromptFile('req_ABC:12/odd', brief, dir);
  assert.equal(path.basename(file), 'req_ABC_12_odd.md', 'the id is reduced to a safe file name');
  assert.equal(fs.readFileSync(file, 'utf8'), brief);
  assert.equal(fs.statSync(file).mode & 0o777, 0o600);
  // A stale file is pruned on the next write; the fresh one stays.
  const old = path.join(dir, 'session-prompts', 'stale.md');
  fs.mkdirSync(path.dirname(old), { recursive: true });
  fs.writeFileSync(old, 'old');
  const past = Date.now() / 1000 - 31 * 24 * 3600;
  fs.utimesSync(old, past, past);
  writePromptFile('req_new', 'x', dir);
  assert.equal(fs.existsSync(old), false);
  assert.equal(fs.existsSync(path.join(dir, 'session-prompts', 'req_new.md')), true);
});

test('trustWorktreeFolder claude: seeds hasTrustDialogAccepted, keeps every other key, is idempotent', () => {
  const dir = tmp();
  process.env.CLAUDE_CONFIG_DIR = dir;
  try {
    const file = path.join(dir, '.claude.json');
    fs.writeFileSync(file, JSON.stringify({ foo: 1, projects: { '/other': { hasTrustDialogAccepted: false, allowedTools: ['Bash'] } } }));
    trustWorktreeFolder('claude', '/wt/feat-x');
    const json = JSON.parse(fs.readFileSync(file, 'utf8'));
    assert.equal(json.foo, 1);
    assert.deepEqual(json.projects['/other'], { hasTrustDialogAccepted: false, allowedTools: ['Bash'] });
    assert.equal(json.projects['/wt/feat-x'].hasTrustDialogAccepted, true);
    const before = fs.readFileSync(file, 'utf8');
    trustWorktreeFolder('claude', '/wt/feat-x');
    assert.equal(fs.readFileSync(file, 'utf8'), before, 'a second pass writes nothing');
    // A file that isn't JSON is never clobbered.
    fs.writeFileSync(file, 'not json{');
    trustWorktreeFolder('claude', '/wt/feat-y');
    assert.equal(fs.readFileSync(file, 'utf8'), 'not json{');
    // No file yet: a minimal one is created (Claude Code writes the same key on "Yes, I trust").
    fs.unlinkSync(file);
    trustWorktreeFolder('claude', '/wt/feat-z');
    assert.equal(JSON.parse(fs.readFileSync(file, 'utf8')).projects['/wt/feat-z'].hasTrustDialogAccepted, true);
  } finally {
    delete process.env.CLAUDE_CONFIG_DIR;
  }
});

test('trustWorktreeFolder codex: appends a projects block, never duplicates one', () => {
  const dir = tmp();
  process.env.CODEX_HOME = dir;
  try {
    const file = path.join(dir, 'config.toml');
    fs.writeFileSync(file, 'model = "gpt-6-astra"\n\n[projects."/other"]\ntrust_level = "trusted"\n');
    trustWorktreeFolder('codex', '/wt/feat-x');
    const text = fs.readFileSync(file, 'utf8');
    assert.ok(text.includes('[projects."/wt/feat-x"]\ntrust_level = "trusted"'));
    assert.ok(text.startsWith('model = "gpt-6-astra"'), 'the user config is untouched');
    trustWorktreeFolder('codex', '/wt/feat-x');
    assert.equal(fs.readFileSync(file, 'utf8'), text, 'an existing entry is never duplicated or overridden');
    // A missing file is created.
    fs.unlinkSync(file);
    trustWorktreeFolder('codex', '/wt/feat-y');
    assert.ok(fs.readFileSync(file, 'utf8').includes('[projects."/wt/feat-y"]\ntrust_level = "trusted"'));
  } finally {
    delete process.env.CODEX_HOME;
  }
});

test('trustWorktreeFolder: devin and opencode keep no persisted trust — nothing is written', () => {
  const dir = tmp();
  process.env.CLAUDE_CONFIG_DIR = dir;
  process.env.CODEX_HOME = path.join(dir, 'codex');
  try {
    trustWorktreeFolder('devin', '/wt/feat-x');
    trustWorktreeFolder('opencode', '/wt/feat-x');
    assert.deepEqual(fs.readdirSync(dir), []);
  } finally {
    delete process.env.CLAUDE_CONFIG_DIR;
    delete process.env.CODEX_HOME;
  }
});

test('setupWarning: a Claude Session without the shephrd plugin is flagged at spawn', async () => {
  const { setupWarning } = await import('./harness.ts');
  const dir = tmp();
  const prev = process.env.CLAUDE_CONFIG_DIR;
  process.env.CLAUDE_CONFIG_DIR = dir;
  try {
    // No install record at all, and one with other plugins only: no report_to_workspace in that Session.
    assert.match(setupWarning('claude') ?? '', /Claude Code has no shephrd plugin .*claude plugin install shephrd@shephrd/);
    fs.mkdirSync(path.join(dir, 'plugins'));
    const file = path.join(dir, 'plugins', 'installed_plugins.json');
    fs.writeFileSync(file, JSON.stringify({ version: 2, plugins: { 'mattpocock-skills@claude-plugins-official': [{}] } }));
    assert.ok(setupWarning('claude'));
    fs.writeFileSync(file, JSON.stringify({ version: 2, plugins: { 'shephrd@shephrd': [{}] } }));
    assert.equal(setupWarning('claude'), null);
    // Installed but switched off in the user settings: its MCP never loads either.
    fs.writeFileSync(path.join(dir, 'settings.json'), JSON.stringify({ enabledPlugins: { 'shephrd@shephrd': false } }));
    assert.match(setupWarning('claude') ?? '', /switched off/);
    fs.writeFileSync(path.join(dir, 'settings.json'), JSON.stringify({ enabledPlugins: { 'shephrd@shephrd': true } }));
    assert.equal(setupWarning('claude'), null);
  } finally {
    if (prev === undefined) delete process.env.CLAUDE_CONFIG_DIR;
    else process.env.CLAUDE_CONFIG_DIR = prev;
  }
});

test('relay: every Codex launch turns subagents off; Claude Code is not given Codex flags', () => {
  const joined = launchArgs('codex').join(' ');
  assert.match(joined, /-c features\.multi_agent=false/);
  assert.match(joined, /-c features\.multi_agent_v2=false/);
  assert.match(launchArgs('codex', 'w1').join(' '), /features\.multi_agent=false/);
  assert.ok(!launchArgs('claude').join(' ').includes('multi_agent'));
});
