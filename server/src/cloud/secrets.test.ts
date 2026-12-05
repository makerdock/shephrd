import assert from 'node:assert/strict';
import { test } from 'node:test';
import { SecretInEnvError, looksLikeSecret, plainEnv, redact, secretNames } from './secrets.ts';

// Built at runtime so no token-shaped literal sits in the repo for scanners to flag.
const GH = ['ghp', 'A'.repeat(36)].join('_');
const FINE = ['github', 'pat', `11ABC${'x'.repeat(60)}`].join('_');
const ANT = `sk-ant-oat01-${'Q'.repeat(40)}`;

test('redact scrubs every token shape and keeps the variable name', () => {
  const text = `clone failed with ${GH}; auth ${FINE}; claude ${ANT}; Authorization: Bearer ${'z'.repeat(30)}; CLAUDE_CODE_OAUTH_TOKEN=${'p'.repeat(20)}`;
  const out = redact(text);
  for (const s of [GH, FINE, ANT, 'z'.repeat(30), 'p'.repeat(20)]) assert.ok(!out.includes(s), `leaked ${s.slice(0, 8)}…`);
  assert.match(out, /CLAUDE_CODE_OAUTH_TOKEN=\S*\[redacted\]/);
  assert.equal(redact('nothing secret here'), 'nothing secret here');
});

test('looksLikeSecret is stable across calls (no global regex state)', () => {
  for (let i = 0; i < 3; i++) assert.equal(looksLikeSecret(GH), true);
  assert.equal(looksLikeSecret('feat/cloud-x-1a2b'), false);
});

test('plainEnv passes ids and refuses credentials by name or by value', () => {
  assert.deepEqual(plainEnv({ SHEPHRD_SESSION: 'r_1', SHEPHRD_BRANCH: 'feat/x-1a2b', SKIP: undefined, NONE: null }), { SHEPHRD_SESSION: 'r_1', SHEPHRD_BRANCH: 'feat/x-1a2b' });
  assert.throws(() => plainEnv({ GH_TOKEN: 'x' }), SecretInEnvError);
  assert.throws(() => plainEnv({ CLAUDE_CODE_OAUTH_TOKEN: 'x' }), SecretInEnvError);
  assert.throws(() => plainEnv({ ANTHROPIC_API_KEY: 'x' }), SecretInEnvError);
  assert.throws(() => plainEnv({ NOTE: GH }), SecretInEnvError);
  assert.throws(() => plainEnv({ NOTE: 'a\nb' }), SecretInEnvError);
  assert.throws(() => plainEnv({ 'bad name': 'x' }), SecretInEnvError);
});

test('the error never echoes the value it refused', () => {
  try {
    plainEnv({ NOTE: GH });
    assert.fail('should throw');
  } catch (err) {
    assert.ok(!(err as Error).message.includes(GH));
  }
});

test('secret names default to the documented ones and can be overridden', () => {
  assert.deepEqual(secretNames({}), { claude: 'CLAUDE_CODE_OAUTH_TOKEN', github: 'GH_TOKEN', nomac: 'NOMAC_API_KEY' });
  assert.deepEqual(secretNames({ SHEPHRD_CLOUD_GH_SECRET: 'GH_TOKEN_SHEPHRD' }), { claude: 'CLAUDE_CODE_OAUTH_TOKEN', github: 'GH_TOKEN_SHEPHRD', nomac: 'NOMAC_API_KEY' });
  assert.equal(secretNames({ SHEPHRD_CLOUD_NOMAC_SECRET: 'NOMAC_KEY_2' }).nomac, 'NOMAC_KEY_2');
});
