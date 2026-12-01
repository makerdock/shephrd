import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { describe, it } from 'node:test';

/**
 * The Workspace agent's endpoint setting (model.ts): the PATCH semantics (absent keeps, null clears, a string sets),
 * the settings file's mode and env precedence (server env wins, then the file, then the env file), the 409 on a
 * pinned field, and the env merge `agent.ts` hands to `query()` — including dropping `ANTHROPIC_API_KEY` once a
 * third-party token is set.
 */
const tmp = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'shephrd-orch-')));
process.env.SHEPHRD_DATA_DIR = tmp;
process.env.SHEPHRD_ENV_FILE = path.join(tmp, 'does-not-exist.env');
const { readOrchestratorModel, orchestratorModelEnv, orchestratorModelStatus, parseOrchestratorModel, updateOrchestratorModel, OrchestratorModelError } = await import('./model.ts');

const env = () => ({ ...process.env });

describe('parseOrchestratorModel', () => {
  it('takes a PATCH: absent fields stay out, null clears, a string sets', () => {
    assert.deepEqual(parseOrchestratorModel({}), {});
    assert.deepEqual(parseOrchestratorModel({ baseUrl: 'https://api.z.ai/api/anthropic' }), { baseUrl: 'https://api.z.ai/api/anthropic' });
    assert.deepEqual(parseOrchestratorModel({ baseUrl: null, model: null, token: null }), { baseUrl: null, model: null, token: null });
    assert.deepEqual(parseOrchestratorModel({ model: 'zai-org/GLM-5.3' }), { model: 'zai-org/GLM-5.3' });
  });

  it('rejects what is not a PATCH', () => {
    for (const bad of [null, 42, 'x', { baseUrl: 'not-a-url' }, { baseUrl: 'ftp://x' }, { model: 'has space' }, { token: '  ' }])
      assert.equal(parseOrchestratorModel(bad), null);
  });
});

describe('updateOrchestratorModel + status', () => {
  it('writes fields, keeps absent ones, clears on null; the file is 0600', () => {
    const s = updateOrchestratorModel({ baseUrl: 'https://inference.baseten.co', model: 'deepseek-ai/DeepSeek-V4.1-Flash', token: 'sk-fake' }, env());
    assert.equal(s.baseUrl, 'https://inference.baseten.co');
    assert.equal(s.model, 'deepseek-ai/DeepSeek-V4.1-Flash');
    assert.equal(s.tokenSource, 'file');
    assert.deepEqual(readOrchestratorModel(), { baseUrl: 'https://inference.baseten.co', model: 'deepseek-ai/DeepSeek-V4.1-Flash', token: 'sk-fake' });
    assert.equal(fs.statSync(path.join(tmp, 'orchestrator-model.json')).mode & 0o777, 0o600);

    const after = updateOrchestratorModel({ model: null }, env());
    assert.equal(after.model, null);
    assert.equal(after.baseUrl, 'https://inference.baseten.co');
    assert.equal(after.tokenSource, 'file');
  });

  it('the server env wins over the file, and a pinned field refuses a PUT', () => {
    const e = { ...env(), SHEPHRD_ORCHESTRATOR_BASE_URL: 'https://api.deepseek.com/anthropic' };
    const s = orchestratorModelStatus(e);
    assert.equal(s.baseUrl, 'https://api.deepseek.com/anthropic');
    assert.deepEqual(s.envOverrides, { baseUrl: true, model: false, token: false });
    assert.throws(() => updateOrchestratorModel({ baseUrl: 'https://x' }, e), OrchestratorModelError);
  });

  it('the env file is the weakest source', () => {
    const envFile = path.join(tmp, 'orch.env');
    fs.writeFileSync(envFile, 'SHEPHRD_ORCHESTRATOR_MODEL=env-file-model\n');
    const e = { ...env(), SHEPHRD_ENV_FILE: envFile };
    // The stored file still wins over the env file for baseUrl; model has no stored value left.
    const s = orchestratorModelStatus(e);
    assert.equal(s.baseUrl, 'https://inference.baseten.co');
    assert.equal(s.model, 'env-file-model');
    assert.deepEqual(s.envOverrides, { baseUrl: false, model: true, token: false });
  });
});

describe('orchestratorModelEnv', () => {
  it('builds the ANTHROPIC_* merge for query() and drops a stray API key when a token is set', () => {
    const e = { ...env(), SHEPHRD_ENV_FILE: path.join(tmp, 'orch.env'), ANTHROPIC_API_KEY: 'sk-ant-real' };
    const out = orchestratorModelEnv(e);
    assert.equal(out.env.ANTHROPIC_BASE_URL, 'https://inference.baseten.co');
    assert.equal(out.env.ANTHROPIC_AUTH_TOKEN, 'sk-fake');
    assert.equal(out.env.ANTHROPIC_API_KEY, undefined);
    assert.equal(out.env.ANTHROPIC_DEFAULT_HAIKU_MODEL, 'env-file-model');
    assert.equal(out.env.ANTHROPIC_DEFAULT_SONNET_MODEL, 'env-file-model');
    assert.equal(out.env.ANTHROPIC_DEFAULT_OPUS_MODEL, 'env-file-model');
    assert.equal(out.model, 'env-file-model');
  });

  it('leaves the tier-model vars alone when no model override is set', () => {
    updateOrchestratorModel({ baseUrl: null, model: null, token: null }, env());
    const out = orchestratorModelEnv({ ...env(), SHEPHRD_ENV_FILE: path.join(tmp, 'does-not-exist.env') });
    assert.equal(out.env.ANTHROPIC_DEFAULT_HAIKU_MODEL, undefined);
    assert.equal(out.model, null);
  });

  it('ignores an endpoint token with no endpoint: the local Claude login must not be replaced by it', () => {
    updateOrchestratorModel({ baseUrl: null, model: null, token: null }, env());
    const out = orchestratorModelEnv({ ...env(), SHEPHRD_ORCHESTRATOR_AUTH_TOKEN: 'third-party', ANTHROPIC_API_KEY: 'sk-ant-real' });
    assert.ok(!('ANTHROPIC_AUTH_TOKEN' in out.env));
    assert.ok(!('ANTHROPIC_API_KEY' in out.env), 'the inherited key stays as it is');
  });
});
