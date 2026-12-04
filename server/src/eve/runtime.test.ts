import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { EveRuntime, eveEnv, settingsKey } from './runtime.ts';

/** The eve process's environment and secret (eve/runtime.ts): built, never inherited; the secret checks exactly. */

describe('eve runtime', () => {
  const s = { baseUrl: 'https://api.subq.ai/v1', model: 'subq-savant-1.4', apiKey: 'sk-test-key', contextTokens: null };

  it('passes only what eve needs: no server keys leak into it', () => {
    const env = eveEnv(s, 'secret', { PATH: '/bin', HOME: '/h', ANTHROPIC_API_KEY: 'sk-ant-x', OPENAI_API_KEY: 'sk-x', GH_TOKEN: 'ghp_x', COMPOSIO_API_KEY: 'c' });
    assert.equal(env.SHEPHRD_EVE_API_KEY, 'sk-test-key');
    assert.equal(env.SHEPHRD_EVE_SECRET, 'secret');
    assert.equal(env.PATH, '/bin');
    for (const k of ['ANTHROPIC_API_KEY', 'OPENAI_API_KEY', 'GH_TOKEN', 'COMPOSIO_API_KEY']) assert.equal(env[k], undefined, k);
    assert.equal(env.SHEPHRD_EVE_CONTEXT_TOKENS, undefined);
  });

  it('a settings change changes the key; the secret never matches while eve is down', () => {
    assert.notEqual(settingsKey(s), settingsKey({ ...s, model: 'other' }));
    const rt = new EveRuntime();
    assert.equal(rt.checkSecret(''), false);
    assert.equal(rt.checkSecret('anything'), false);
    assert.equal(rt.checkSecret(undefined), false);
    assert.equal(rt.running, false);
  });
});
