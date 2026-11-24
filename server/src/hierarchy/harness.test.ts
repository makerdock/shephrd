import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { launchArgs, rolePreamble, setupWarning } from './harness.ts';
import { startupMenuShown } from '../herdr/client.ts';
import { locateOptions } from '../prompts/answer.ts';

// Screens as each harness drew them at startup (herdr `pane.read`, trailing blank rows included: Codex draws inline at
// the top of the pane, so its screen ends in empty rows).
const CODEX_HOOKS = `  Hooks need review\n  4 hooks are new or changed.\n\n› 1. Review hooks\n  2. Trust all and continue\n  3. Continue without trusting (hooks won't run)\n\n  enter confirm · esc skip${'\n'.repeat(25)}`;
const CODEX_IDLE = `  >_ OpenAI Codex (v0.160.0)\n\n› Ask Codex to do anything\n\n  GPT-6-Astra high fast · /tmp/x\n  ? for shortcuts${'\n'.repeat(25)}`;
const DEVIN_TRUST = ` ✱ Do you trust the authors of this directory?\n   For security, devin should not be run in directories with untrusted content.\n /tmp/wt\n ❭ 1 Yes, trust\n   2 No, exit\n ↑↓ select · ↵ confirm · esc cancel\n`;
const DEVIN_IDLE = `───\n❭ Ask Devin to build features, fix bugs, or work on your code\n───\nSWE-2 High        Type @ to mention files\n`;
const CLAUDE_TRUST = ` Do you trust the files in this folder?\n\n ❯ 1. Yes, I trust this folder\n   2. No, exit\n\n Enter to confirm · Esc to cancel\n`;

test('a startup menu holds the first message back; an idle composer does not', () => {
  assert.equal(startupMenuShown(CODEX_HOOKS), true);
  assert.equal(startupMenuShown(DEVIN_TRUST), true);
  assert.equal(startupMenuShown(CLAUDE_TRUST), true);
  assert.equal(startupMenuShown(CODEX_IDLE), false);
  assert.equal(startupMenuShown(DEVIN_IDLE), false);
  assert.equal(startupMenuShown(''), false);
});

test("Devin's options (❭ cursor, no dot after the number) are located for answering", () => {
  assert.deepEqual(locateOptions(DEVIN_TRUST, ['Yes, trust', 'No, exit']), { lines: [3, 4], cursor: 0 });
  assert.deepEqual(locateOptions(CODEX_HOOKS, ['Review hooks', 'Trust all and continue', "Continue without trusting (hooks won't run)"])?.cursor, 0);
});

test('non-Claude harnesses get the role line and Codex its quiet-start flags', () => {
  assert.equal(rolePreamble('claude', 'shephrd'), '');
  assert.match(rolePreamble('devin', 'shephrd'), /^Shephrd: you are a Project agent in shephrd, running on Devin\. .*report_to_workspace/);
  assert.deepEqual(launchArgs('codex'), ['--no-daemon', '-c', 'check_for_update_on_startup=false']);
  assert.deepEqual(launchArgs('devin'), []);
});

test('a harness without the shephrd MCP server in its config is flagged at spawn', () => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'shephrd-codex-home-'));
  const prev = process.env.CODEX_HOME;
  process.env.CODEX_HOME = home;
  try {
    fs.writeFileSync(path.join(home, 'config.toml'), 'model = "x"\n[mcp_servers.linear]\nurl = "https://x"\n');
    assert.match(setupWarning('codex') ?? '', /Codex has no shephrd MCP server .* plugins\/codex\/install\.sh/);
    fs.appendFileSync(path.join(home, 'config.toml'), '\n[mcp_servers.shephrd]\ncommand = "node"\n');
    assert.equal(setupWarning('codex'), null);
    assert.equal(setupWarning('claude'), null, 'Claude Code gets it from its plugin');
  } finally {
    if (prev === undefined) delete process.env.CODEX_HOME;
    else process.env.CODEX_HOME = prev;
  }
});
