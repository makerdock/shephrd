import assert from 'node:assert/strict';
import { beforeEach, describe, it } from 'node:test';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { config } from '../config.ts';
import { applyOrchestratorHarness, orchestratorHarnessStatus, updateOrchestratorHarness } from './orchestrator-harness.ts';
import { listOrchestratorModels, orchestratorHarnessView, resetOrchestratorModelCache, type ModelSource } from './orchestrator-models.ts';

/** The status the Mac shows, the model for each harness, and the harness's own model list (orchestrator-models.ts). */
describe('orchestrator model settings', () => {
  config.dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'shephrd-models-'));
  const file = () => path.join(config.dataDir, 'orchestrator-harness.json');
  beforeEach(() => {
    fs.rmSync(file(), { force: true });
    resetOrchestratorModelCache();
  });

  it('regression: the status route answers what the file says, sdk is never shown as eve', () => {
    fs.writeFileSync(file(), JSON.stringify({ driver: 'sdk', harness: 'claude', model: null }));
    assert.deepEqual(orchestratorHarnessView(), { driver: 'sdk', harness: 'claude', model: null });
    // The file changes under a running server: the next read follows it, nothing is cached.
    fs.writeFileSync(file(), JSON.stringify({ driver: 'eve', harness: 'eve', model: null }));
    assert.equal(orchestratorHarnessView({}).driver, 'eve');
    fs.writeFileSync(file(), JSON.stringify({ driver: 'sdk', harness: 'claude', model: null }));
    assert.equal(orchestratorHarnessView().driver, 'sdk');
    assert.equal(orchestratorHarnessView().harness, 'claude');
    // A stale eve harness beside an sdk driver is still sdk.
    fs.writeFileSync(file(), JSON.stringify({ driver: 'sdk', harness: 'eve', model: null }));
    assert.equal(orchestratorHarnessView().driver, 'sdk');
  });

  it('eve reports its default model while the model is null, an override replaces it', () => {
    updateOrchestratorHarness({ driver: 'eve', harness: 'eve', model: null });
    assert.equal(orchestratorHarnessView({}).defaultModel, 'subq-savant-1.4');
    assert.equal(orchestratorHarnessView({ SHEPHRD_EVE_MODEL: 'other-model' }).defaultModel, 'other-model');
  });

  it('keeps a Claude model on the SDK and drops it when the harness moves', () => {
    assert.deepEqual(updateOrchestratorHarness({ driver: 'sdk', harness: 'claude', model: 'sonnet' }), { driver: 'sdk', harness: 'claude', model: 'sonnet' });
    assert.equal(orchestratorHarnessStatus().model, 'sonnet');
    assert.deepEqual(updateOrchestratorHarness({ driver: 'acpx', harness: 'codex' }), { driver: 'acpx', harness: 'codex', model: null }, 'a Claude id does not follow the harness to Codex');
    updateOrchestratorHarness({ model: 'gpt-5.2' });
    assert.equal(applyOrchestratorHarness({ driver: 'acpx', harness: 'codex' }).model, 'gpt-5.2', 'same harness keeps its model');
    assert.equal(applyOrchestratorHarness({ driver: 'sdk', harness: 'claude', model: 'opus' }).model, 'opus', 'a PATCH that names the model keeps it');
  });

  it('lists the running harness models, keeps them a minute, and answers empty when nothing can say', async () => {
    updateOrchestratorHarness({ driver: 'sdk', harness: 'claude' });
    const models = [{ id: 'default', name: 'Default' }, { id: 'opus', name: 'Opus' }];
    let asked = 0;
    const src: ModelSource = { listModels: async () => (asked++, { kind: 'sdk', models }) };
    const none: ModelSource = { listModels: async () => null };
    assert.deepEqual((await listOrchestratorModels([none, src], 1000)).models, models, 'the first agent that answers wins');
    assert.deepEqual((await listOrchestratorModels([none], 2000)).models, models, 'a kept answer serves the next minute');
    assert.equal(asked, 1);
    resetOrchestratorModelCache();
    assert.deepEqual((await listOrchestratorModels([none])).models, [], 'no agent can say: empty, the app shows a text field');
    resetOrchestratorModelCache();
    assert.deepEqual((await listOrchestratorModels([{ listModels: async () => ({ kind: 'acpx', models }) }])).models, [], 'a list from another driver is ignored');
  });
});
