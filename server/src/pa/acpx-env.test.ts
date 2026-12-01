import { test } from 'node:test';
import assert from 'node:assert/strict';
import { acpxEnv, targetEnv } from './acpx.ts';

// A server started inside a herdr pane passed HERDR_PANE_ID to its background Claude runs (Workspace profiles, logo
// runs), and herdr bound their headless sessions to that pane: the primary checkout's tab got capacitr-app's profile
// run, refused as headless, and was read from its screen from then on.
test('background Claude runs never carry the herdr pane identity', () => {
  const env = acpxEnv({ PATH: '/usr/bin', HOME: '/h', HERDR_PANE_ID: 'w13P:p1', HERDR_TAB_ID: 'w13P:t1', HERDR_WORKSPACE_ID: 'w13P', HERDR_ENV: '1', HERDR_SOCKET_PATH: '/s' });
  for (const k of ['HERDR_PANE_ID', 'HERDR_TAB_ID', 'HERDR_WORKSPACE_ID', 'HERDR_ENV']) assert.equal(env[k], undefined, k);
  assert.equal(env.HOME, '/h');
  assert.equal(env.HERDR_SOCKET_PATH, '/s', 'the socket stays: a run may still call herdr');
  assert.ok(env.PATH?.includes('/usr/bin'));
});

test('Codex subscription auth wins over inherited and per-target API credentials', () => {
  const inherited = { OPENAI_API_KEY: 'inherited-key', CODEX_API_KEY: 'other-key', OPENAI_BASE_URL: 'https://example.test', CODEX_CONFIG: '{"model":"custom-model","model_provider":"other"}' };
  const env = { ...acpxEnv(inherited), ...targetEnv({ agent: 'codex', env: { OPENAI_API_KEY: 'target-key', DEFAULT_AUTH_REQUEST: 'api-key' } }, inherited) };
  for (const key of ['OPENAI_API_KEY', 'CODEX_API_KEY', 'OPENAI_BASE_URL', 'DEFAULT_AUTH_REQUEST']) assert.equal(env[key], undefined, key);
  const overrides = JSON.parse(env.CODEX_CONFIG!);
  assert.equal(overrides.forced_login_method, 'chatgpt');
  assert.equal(overrides.model_provider, 'openai');
  assert.equal(overrides.model, 'custom-model');
});

test('subscription enforcement leaves other harness credentials untouched', () => {
  const env = { ANTHROPIC_API_KEY: 'test-key', CODEX_CONFIG: 'not used by Claude' };
  assert.deepEqual(targetEnv({ agent: 'claude', env }), env);
});
