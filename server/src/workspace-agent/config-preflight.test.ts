import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { preflightOrchestratorConfig, type PreflightDeps } from './config-preflight.ts';

const deps = (over: Partial<PreflightDeps> = {}): PreflightDeps => ({ which: () => '/bin/x', key: () => 'k', reach: async () => true, ...over });

describe('config preflight', () => {
  it('passes a Claude SDK config with nothing to check', async () => {
    assert.equal(await preflightOrchestratorConfig({ driver: 'sdk', harness: 'claude', model: null }, {}, deps({ which: () => null, key: () => null })), null);
  });
  it('refuses Codex or Devin when their CLI is missing, naming it', async () => {
    const f = await preflightOrchestratorConfig({ driver: 'acpx', harness: 'codex', model: null }, {}, deps({ which: () => null }));
    assert.equal(f?.check, 'harness');
    assert.match(f!.reason, /codex isn't installed/);
    assert.equal(await preflightOrchestratorConfig({ driver: 'acpx', harness: 'devin', model: null }, {}, deps()), null);
  });
  it('refuses eve without a key', async () => {
    const f = await preflightOrchestratorConfig({ driver: 'eve', harness: 'eve', model: null }, {}, deps({ key: () => null }));
    assert.equal(f?.check, 'key');
  });
  it('probes a new endpoint, and Save anyway skips only the probe', async () => {
    const down = deps({ reach: async () => false });
    const f = await preflightOrchestratorConfig(null, { endpoint: 'https://models.example.com/v1' }, down);
    assert.equal(f?.check, 'endpoint');
    assert.match(f!.reason, /models\.example\.com/);
    assert.equal(await preflightOrchestratorConfig(null, { endpoint: 'https://models.example.com/v1', skipEndpoint: true }, down), null);
    assert.equal(await preflightOrchestratorConfig(null, { endpoint: null }, down), null, 'clearing the endpoint needs no probe');
  });
});
