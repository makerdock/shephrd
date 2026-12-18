import assert from 'node:assert/strict';
import { afterEach, beforeEach, describe, it } from 'node:test';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { config } from '../config.ts';
import { writeHarnessSettings } from '../settings.ts';
import { agentSession, saveAgentSession } from './ledger.ts';
import { eveFallbackNotice, isFreshInstall, orchestratorHarnessFor, orchestratorHarnessStatus, pinExistingInstall } from './orchestrator-harness.ts';
import { orchestratorHarnessView } from './orchestrator-models.ts';

/** The eve default for new installs and new agents (docs/plans/supervisor-restructure, T3), and the pin that keeps existing installs where they are. */

const KEYS = ['SHEPHRD_EVE_API_KEY', 'SUBQ_API_KEY', 'SHEPHRD_EVE_BASE_URL'];
const saved: Record<string, string | undefined> = {};
const harnessFile = () => path.join(config.dataDir, 'orchestrator-harness.json');
// The shared test database is not ours to read or empty: whether Workspace agent rows exist is injected.
let agents = false;
const hasAgents = () => agents;
const pin = () => pinExistingInstall(hasAgents);

beforeEach(() => {
  for (const k of KEYS) {
    saved[k] = process.env[k];
    delete process.env[k];
  }
  config.dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'shephrd-default-'));
  agents = false;
});
afterEach(() => {
  for (const k of KEYS) {
    if (saved[k] === undefined) delete process.env[k];
    else process.env[k] = saved[k];
  }
});

describe('eve default and the existing-install pin', () => {
  it('a fresh install is new, gets no file, and resolves to eve with SubQ and the default model', () => {
    process.env.SUBQ_API_KEY = 'k';
    assert.equal(isFreshInstall(config.dataDir, hasAgents), true);
    assert.equal(pin(), false);
    assert.equal(fs.existsSync(harnessFile()), false);
    assert.deepEqual(orchestratorHarnessStatus(), { driver: 'eve', harness: 'eve', model: null });
    assert.deepEqual(orchestratorHarnessView(), { driver: 'eve', harness: 'eve', model: null, defaultModel: 'subq-savant-1.4' });
    assert.equal(eveFallbackNotice(), null);
  });

  it('an install with a Workspace agent row is pinned to what it ran: Claude on the SDK', () => {
    process.env.SUBQ_API_KEY = 'k';
    agents = true;
    assert.equal(isFreshInstall(config.dataDir, hasAgents), false);
    assert.equal(pin(), true);
    assert.deepEqual(JSON.parse(fs.readFileSync(harnessFile(), 'utf8')), { driver: 'sdk', harness: 'claude', model: null });
    assert.deepEqual(orchestratorHarnessStatus(), { driver: 'sdk', harness: 'claude', model: null }, 'eve is not picked even with a key');
  });

  it('pins the primary harness an install followed (Codex through acpx), from a playbook alone', () => {
    fs.mkdirSync(path.join(config.dataDir, 'playbook'), { recursive: true });
    fs.writeFileSync(path.join(config.dataDir, 'playbook', 'global.md'), 'x');
    assert.equal(isFreshInstall(config.dataDir, hasAgents), false, 'a playbook is prior state');
    writeHarnessSettings({ orchestrator: 'codex', worker: 'codex' });
    assert.equal(pin(), true);
    assert.deepEqual(JSON.parse(fs.readFileSync(harnessFile(), 'utf8')), { driver: 'acpx', harness: 'codex', model: null });
    writeHarnessSettings({ orchestrator: 'claude', worker: 'claude' });
  });

  it('is idempotent and never overwrites an existing file', () => {
    const body = `${JSON.stringify({ driver: 'eve', harness: 'eve', model: 'my-model' })}\n`;
    agents = true;
    fs.writeFileSync(harnessFile(), body);
    assert.equal(pin(), false);
    assert.equal(fs.readFileSync(harnessFile(), 'utf8'), body);
    fs.rmSync(harnessFile());
    assert.equal(pin(), true);
    const pinned = fs.readFileSync(harnessFile(), 'utf8');
    assert.equal(pin(), false);
    assert.equal(fs.readFileSync(harnessFile(), 'utf8'), pinned);
  });

  it('falls back to Claude without a SubQ key, with a notice, and never writes the fallback', () => {
    assert.deepEqual(orchestratorHarnessStatus(), { driver: 'sdk', harness: 'claude', model: null });
    assert.match(eveFallbackNotice() ?? '', /no SubQ key/);
    assert.equal(fs.existsSync(harnessFile()), false);
    process.env.SUBQ_API_KEY = 'k';
    assert.equal(orchestratorHarnessStatus().driver, 'eve', 'adding the key moves the default');
    process.env.SHEPHRD_EVE_BASE_URL = 'not a url';
    assert.equal(orchestratorHarnessStatus().driver, 'sdk', 'an unusable base URL falls back too');
  });

  it('a running agent keeps its recorded driver; only an agent without a session takes the default', () => {
    process.env.SUBQ_API_KEY = 'k';
    saveAgentSession('t3-old', 's1', '/repo', 'sdk');
    // No file (a fresh install that fell back to Claude, key added later): the recorded agent stays on its driver.
    assert.deepEqual(orchestratorHarnessFor(agentSession('t3-old')!.driver), { driver: 'sdk', harness: 'claude', model: null });
    assert.deepEqual(orchestratorHarnessFor('acpx-codex'), { driver: 'acpx', harness: 'codex', model: null });
    assert.deepEqual(orchestratorHarnessFor(agentSession('t3-new')?.driver), { driver: 'eve', harness: 'eve', model: null });
    // An explicit setting applies to everyone.
    fs.writeFileSync(harnessFile(), `${JSON.stringify({ driver: 'eve', harness: 'eve', model: null })}\n`);
    assert.equal(orchestratorHarnessFor('sdk').driver, 'eve');
  });
});
