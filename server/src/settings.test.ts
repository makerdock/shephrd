import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import { config } from './config.ts';
import { onHarnessSettingsChange, parseHarnessSettings, readHarnessSettings, writeHarnessSettings } from './settings.ts';
import { targetEnv } from './pa/acpx.ts';
import { launchArgs } from './hierarchy/harness.ts';

test('primary defaults to Claude and notifies running consumers after persisting', () => {
  const previousDir = config.dataDir;
  config.dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'shephrd-primary-'));
  let observed = false;
  const unsubscribe = onHarnessSettingsChange((next, previous) => {
    assert.equal(previous.orchestrator, 'claude');
    assert.deepEqual(next, readHarnessSettings());
    assert.equal(next.orchestrator, 'devin');
    observed = true;
  });
  try {
    assert.deepEqual(readHarnessSettings(), { orchestrator: 'claude', worker: 'claude' });
    writeHarnessSettings({ orchestrator: 'devin', worker: 'codex' });
    assert.equal(observed, true);
  } finally { unsubscribe(); config.dataDir = previousDir; }
});

test('invalid settings are rejected instead of silently succeeding', () => {
  assert.equal(parseHarnessSettings({ orchestrator: 'typo' }), null);
  assert.equal(parseHarnessSettings({ worker: 'typo' }), null);
  assert.equal(parseHarnessSettings([]), null);
  assert.deepEqual(parseHarnessSettings({ worker: 'codex' }), { worker: 'codex' });
});

test('Codex launches use ChatGPT login and acpx strips inherited API credentials', () => {
  assert.ok(launchArgs('codex').includes('forced_login_method="chatgpt"'));
  const env = targetEnv({ agent: 'codex', env: { OPENAI_API_KEY: 'test-key', CODEX_API_KEY: 'test-key', KEEP: 'yes' } }, { CODEX_CONFIG: '{"model_provider":"other","check_for_update_on_startup":false}' });
  assert.equal(env.OPENAI_API_KEY, undefined);
  assert.equal(env.CODEX_API_KEY, undefined);
  assert.equal(env.DEFAULT_AUTH_REQUEST, undefined);
  assert.equal(env.KEEP, 'yes');
  assert.deepEqual(JSON.parse(env.CODEX_CONFIG!), { model_provider: 'openai', check_for_update_on_startup: false, forced_login_method: 'chatgpt' });
  assert.deepEqual(targetEnv({ agent: 'claude', env: { ANTHROPIC_AUTH_TOKEN: 'test-token' } }), { ANTHROPIC_AUTH_TOKEN: 'test-token' });
});
