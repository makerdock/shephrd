import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import fs from 'node:fs';
import path from 'node:path';
import { afterEach, describe, it } from 'node:test';
import type { ServerEvent, SupervisorHarnessStatus } from '@shephrd/shared';
import { config } from '../config.ts';
import { updateOrchestratorHarness } from '../workspace-agent/orchestrator-harness.ts';
import type { AgentBackend, BackendEvents, BackendUserContent } from '../workspace-agent/backend.ts';
import { SupervisorAgent, isModelRejection } from './agent.ts';
import { SUPERVISOR_DEFAULT_MODEL, parseSupervisorHarness, supervisorConfigFingerprint, supervisorHarnessStatus, supervisorSessionKey, updateSupervisorHarness } from './harness.ts';

assert.ok(process.env.SHEPHRD_DATA_DIR, 'run through `npm test` (SHEPHRD_DATA_DIR must be a temp dir)');
const file = () => path.join(config.dataDir, 'supervisor-harness.json');
const reset = () => fs.rmSync(file(), { force: true });

describe('Supervisor harness store', () => {
  afterEach(reset);

  it('defaults to the SDK on Claude, claude-fable-5-2', () => {
    reset();
    assert.deepEqual(supervisorHarnessStatus(), { driver: 'sdk', harness: 'claude', model: SUPERVISOR_DEFAULT_MODEL, defaultModel: SUPERVISOR_DEFAULT_MODEL });
    assert.equal(SUPERVISOR_DEFAULT_MODEL, 'claude-fable-5-2');
  });

  it('parses a PATCH: absent untouched, null clears, eve and junk refused', () => {
    assert.deepEqual(parseSupervisorHarness({}), {});
    assert.deepEqual(parseSupervisorHarness({ driver: 'acpx', harness: 'codex', model: ' gpt-5.2 ' }), { driver: 'acpx', harness: 'codex', model: 'gpt-5.2' });
    assert.deepEqual(parseSupervisorHarness({ driver: null, harness: null, model: null }), { driver: null, harness: null, model: null });
    assert.equal(parseSupervisorHarness({ harness: 'eve' }), null);
    assert.equal(parseSupervisorHarness({ driver: 'eve' }), null);
    assert.equal(parseSupervisorHarness({ model: 'has spaces' }), null);
    assert.equal(parseSupervisorHarness([]), null);
    assert.equal(parseSupervisorHarness('sdk'), null);
  });

  it('writes 0600, round-trips, and drops the model on a harness switch', () => {
    const s = updateSupervisorHarness({ model: 'claude-opus-5-5' });
    assert.equal(s.model, 'claude-opus-5-5');
    assert.equal(fs.statSync(file()).mode & 0o777, 0o600);
    assert.deepEqual(updateSupervisorHarness({ harness: 'codex' }), { driver: 'acpx', harness: 'codex', model: null, defaultModel: null });
    assert.equal(updateSupervisorHarness({ driver: 'sdk' }).harness, 'claude');
    assert.equal(updateSupervisorHarness({ harness: null, model: null }).model, SUPERVISOR_DEFAULT_MODEL);
  });

  it('files a session under driver and model, so another model never resumes it', () => {
    const claude = supervisorHarnessStatus();
    assert.notEqual(supervisorSessionKey(claude, 'claude-fable-5-2'), supervisorSessionKey(claude, null));
    const codex: SupervisorHarnessStatus = { driver: 'acpx', harness: 'codex', model: null };
    assert.match(supervisorSessionKey(codex, null), /^acpx-codex:v2:/);
    assert.notEqual(supervisorSessionKey(codex, 'a'), supervisorSessionKey(codex, 'b'));
    assert.notEqual(supervisorConfigFingerprint(claude), supervisorConfigFingerprint(codex));
  });

  it('recognises a rejected model, not any failed turn', () => {
    assert.ok(isModelRejection('There\'s an issue with the selected model (claude-fable-5-2). It does not exist.'));
    assert.ok(isModelRejection('404 model: x not_found_error'));
    assert.ok(!isModelRejection('Turn ended: error_max_turns'));
    assert.ok(!isModelRejection('fetch failed'));
  });
});

class Probe implements AgentBackend {
  readonly kind = 'sdk' as const;
  readonly supportsImages = false;
  static made: { harness: SupervisorHarnessStatus; model: string | null; resume: string | undefined; backend: Probe }[] = [];
  pushed: string[] = [];
  closed = false;
  events: BackendEvents;
  constructor(events: BackendEvents) {
    this.events = events;
  }
  start() {}
  pushUser(c: BackendUserContent) {
    this.pushed.push(String(c));
  }
  pushSystem(t: string) {
    this.pushed.push(t);
  }
  async interrupt() {}
  close() {
    this.closed = true;
  }
}

describe('SupervisorAgent start reads the Supervisor setting', () => {
  afterEach(() => {
    reset();
    updateOrchestratorHarness({ driver: null, harness: null, model: null });
  });
  const make = () => {
    Probe.made = [];
    const fleet = Object.assign(new EventEmitter(), { state: { workspaces: [] } });
    const emitted: ServerEvent[] = [];
    const agent = new SupervisorAgent(fleet as never, (e) => emitted.push(e));
    agent.makeBackend = (events, ctx) => {
      const backend = new Probe(events);
      Probe.made.push({ harness: ctx.harness, model: ctx.model, resume: ctx.resume, backend });
      return backend;
    };
    return agent;
  };
  const settle = () => new Promise((r) => setTimeout(r, 30));

  it('runs claude-fable-5-2 while the orchestrator setting differs', async () => {
    updateOrchestratorHarness({ driver: 'acpx', harness: 'codex', model: 'gpt-5.2' });
    const agent = make();
    assert.equal(agent.state.harness, 'claude', 'the exposed harness is the Supervisor\'s, not the orchestrator\'s codex');
    agent.report('hi');
    await settle();
    assert.equal(Probe.made.length, 1);
    assert.deepEqual([Probe.made[0]!.harness.driver, Probe.made[0]!.harness.harness, Probe.made[0]!.model], ['sdk', 'claude', 'claude-fable-5-2']);
    assert.equal(agent.state.harness, 'claude');
  });

  it('a Supervisor change moves it; the orchestrator setting does not', async () => {
    const agent = make();
    updateSupervisorHarness({ harness: 'codex', model: 'gpt-5.2' });
    agent.applyConfig();
    agent.report('hi');
    await settle();
    assert.deepEqual([Probe.made[0]!.harness.harness, Probe.made[0]!.model], ['codex', 'gpt-5.2']);
    assert.equal(agent.state.harness, 'codex');
  });

  it('a rejected model falls back to the default model, warns, replays the input, and never leaves it off', async () => {
    const agent = make();
    agent.report('please');
    await settle();
    const first = Probe.made[0]!;
    first.backend.events.failed(new Error('There\'s an issue with the selected model. It does not exist.'));
    await settle();
    assert.equal(Probe.made.length, 2, 'restarted');
    assert.ok(first.backend.closed);
    assert.equal(Probe.made[1]!.model, null, 'the Claude default model');
    assert.match(agent.state.warning ?? '', /claude-fable-5-2 was rejected/);
    assert.notEqual(agent.state.status, 'error');
    assert.match(Probe.made[1]!.backend.pushed[0] ?? '', /please/, 'the input that hit the rejection runs again');
    // A second rejection on the fallback is a real error, not a loop.
    Probe.made[1]!.backend.events.failed(new Error('model not found'));
    assert.equal(agent.state.status, 'error');
    assert.equal(Probe.made.length, 2);
    // Changing the setting clears the warning and tries the configured model again.
    updateSupervisorHarness({ model: 'claude-opus-5-5' });
    agent.applyConfig();
    assert.equal(agent.state.warning, null);
  });
});
