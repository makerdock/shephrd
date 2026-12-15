import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { config } from '../config.ts';
import { readHarnessSettings, writeHarnessSettings } from '../settings.ts';
import { applyOrchestratorHarness, backendSessionKey, driverKey, followPrimaryHarness, orchestratorHarnessStatus, parseOrchestratorHarness, updateOrchestratorHarness } from './orchestrator-harness.ts';

/**
 * The harness setting (orchestrator-harness.ts): validation of the PATCH bodies, the file round-trip, and the
 * defaults. The test suite runs with a throwaway SHEPHRD_DATA_DIR, so the writes land nowhere real.
 */

describe('orchestrator harness settings', () => {
  config.dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'shephrd-harness-'));
  it('defaults to Claude on the Agent SDK with no file', () => {
    assert.deepEqual(orchestratorHarnessStatus(), { driver: 'sdk', harness: 'claude', model: null });
  });

  it('parses PATCH bodies: absent untouched, null clears, values validate', () => {
    assert.deepEqual(parseOrchestratorHarness({}), {});
    assert.deepEqual(parseOrchestratorHarness({ driver: 'acpx', harness: 'codex', model: 'gpt-5.2' }), { driver: 'acpx', harness: 'codex', model: 'gpt-5.2' });
    assert.deepEqual(parseOrchestratorHarness({ driver: null, harness: null, model: null }), { driver: null, harness: null, model: null });
    assert.equal(parseOrchestratorHarness({ driver: 'emacs' }), null);
    assert.equal(parseOrchestratorHarness({ harness: 'opencode' }), null);
    assert.equal(parseOrchestratorHarness({ model: 'has spaces' }), null);
    assert.equal(parseOrchestratorHarness(null), null);
    assert.equal(parseOrchestratorHarness('acpx'), null);
  });

  it('eve is its own driver: chosen by driver or harness, keeps its model, one session key across models', () => {
    assert.deepEqual(parseOrchestratorHarness({ driver: 'eve', harness: 'eve' }), { driver: 'eve', harness: 'eve' });
    assert.deepEqual(updateOrchestratorHarness({ driver: 'eve', harness: 'eve', model: 'subq-savant-1.4' }), { driver: 'eve', harness: 'eve', model: 'subq-savant-1.4' });
    assert.equal(driverKey('eve', 'eve'), 'eve');
    const s = orchestratorHarnessStatus();
    assert.equal(backendSessionKey(s, 'subq-savant-1.4', {}), 'eve');
    assert.equal(backendSessionKey(s, 'another-model', {}), 'eve', 'a model change resumes the same eve session');
    // Back to Claude: eve's model must not leak into the SDK status.
    assert.deepEqual(updateOrchestratorHarness({ driver: 'sdk', harness: 'claude' }), { driver: 'sdk', harness: 'claude', model: null });
    updateOrchestratorHarness({ driver: null, harness: null, model: null });
  });

  it('a PATCH writes only its own fields and reads back', () => {
    const after = updateOrchestratorHarness({ driver: 'acpx', harness: 'codex' });
    assert.deepEqual(after, { driver: 'acpx', harness: 'codex', model: null });
    const model = updateOrchestratorHarness({ model: 'gpt-5.2-codex' });
    assert.deepEqual(model, { driver: 'acpx', harness: 'codex', model: 'gpt-5.2-codex' }, 'driver and harness survive a model patch');
    const cleared = updateOrchestratorHarness({ driver: null, harness: null, model: null });
    assert.deepEqual(cleared, { driver: 'sdk', harness: 'claude', model: null }, 'null clears back to the defaults');
  });

  it('inherits the primary and supports Devin without a Claude fallback', () => {
    writeHarnessSettings({ orchestrator: 'devin', worker: 'codex' });
    assert.deepEqual(orchestratorHarnessStatus(), { driver: 'acpx', harness: 'devin', model: null });
    assert.deepEqual(parseOrchestratorHarness({ harness: 'devin' }), { harness: 'devin' });
    writeHarnessSettings({ orchestrator: 'opencode', worker: 'codex' });
    assert.deepEqual(orchestratorHarnessStatus(), { driver: 'sdk', harness: 'claude', model: null }, 'OpenCode has no headless driver');
    writeHarnessSettings({ orchestrator: 'claude', worker: 'claude' });
  });

  it('eve stays when the primary harness changes, and leaving it inherits the primary without rewriting it', () => {
    writeHarnessSettings({ orchestrator: 'claude', worker: 'claude' });
    updateOrchestratorHarness({ driver: null, harness: null, model: null });
    assert.equal(followPrimaryHarness('devin'), true);
    assert.deepEqual(orchestratorHarnessStatus(), { driver: 'acpx', harness: 'devin', model: null }, 'off eve, the Workspace agents follow the primary');

    applyOrchestratorHarness({ driver: 'eve', harness: 'eve', model: null });
    assert.equal(readHarnessSettings().orchestrator, 'claude', 'eve never becomes the primary harness');
    writeHarnessSettings({ orchestrator: 'devin', worker: 'claude' });
    assert.equal(followPrimaryHarness('devin'), false);
    assert.deepEqual(orchestratorHarnessStatus(), { driver: 'eve', harness: 'eve', model: null }, 'a new primary does not replace eve');
    assert.equal(followPrimaryHarness('opencode'), false, 'OpenCode has no headless driver');

    // "Run on the primary agent": both cleared. The Workspace agents inherit it and the primary is not written.
    writeHarnessSettings({ orchestrator: 'opencode', worker: 'claude' });
    assert.deepEqual(applyOrchestratorHarness({ driver: null, harness: null, model: null }), { driver: 'sdk', harness: 'claude', model: null });
    assert.equal(readHarnessSettings().orchestrator, 'opencode', 'leaving eve keeps an OpenCode primary');
    writeHarnessSettings({ orchestrator: 'devin', worker: 'claude' });
    assert.deepEqual(orchestratorHarnessStatus(), { driver: 'acpx', harness: 'devin', model: null });
    assert.equal(applyOrchestratorHarness({ driver: 'acpx', harness: 'codex' }).harness, 'codex');
    assert.equal(readHarnessSettings().orchestrator, 'codex', 'a picked harness still becomes the primary');
    updateOrchestratorHarness({ driver: null, harness: null, model: null });
    writeHarnessSettings({ orchestrator: 'claude', worker: 'claude' });
  });

  it('never runs Claude through acpx: a saved or sent acpx + claude is the SDK, without the acpx model', () => {
    assert.deepEqual(updateOrchestratorHarness({ driver: 'acpx', harness: 'claude', model: 'gpt-5.2-codex' }), { driver: 'sdk', harness: 'claude', model: null });
    assert.deepEqual(updateOrchestratorHarness({ driver: null, harness: 'claude' }), { driver: 'sdk', harness: 'claude', model: null });
    updateOrchestratorHarness({ driver: null, harness: null, model: null });
  });

  it('driverKey keys the ledger sessions per driver', () => {
    assert.equal(driverKey('sdk', 'claude'), 'sdk');
    assert.equal(driverKey('acpx', 'claude'), 'acpx-claude');
    assert.equal(driverKey('acpx', 'codex'), 'acpx-codex');
    assert.notEqual(driverKey('acpx', 'claude'), driverKey('acpx', 'codex'), 'a harness switch must not resume');
  });

  it('pins ACP sessions to model and endpoint options without exposing credentials', () => {
    const status = { driver: 'acpx' as const, harness: 'codex' as const, model: null };
    const key = backendSessionKey(status, null, {});
    assert.equal(key, backendSessionKey(status, null, {}));
    assert.notEqual(key, backendSessionKey(status, 'other-model', {}));
    const endpointKey = backendSessionKey({ ...status, harness: 'claude' }, null, { ANTHROPIC_AUTH_TOKEN: 'test-secret' });
    assert.ok(!endpointKey.includes('test-secret'));
    assert.notEqual(endpointKey, backendSessionKey({ ...status, harness: 'claude' }, null, {}));
  });
});
