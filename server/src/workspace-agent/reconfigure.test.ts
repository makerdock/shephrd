import assert from 'node:assert/strict';
import { test } from 'node:test';
import { WorkspaceAgent, chainHandoff, transcriptHandoff } from './agent.ts';
import { agentSession, saveAgentSession } from './ledger.ts';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import type { AgentBackend, BackendEvents } from './backend.ts';
import type { Fleet } from '../fleet.ts';
import { config } from '../config.ts';
import { recordGood } from './last-good.ts';

test('settings wait for queued turns, then detach the old driver without stale callbacks corrupting state', () => {
  const agent = new WorkspaceAgent('settings-test', {} as Fleet, () => {});
  const internal = agent as unknown as { backend: AgentBackend | null; scopedBackendEvents(): BackendEvents };
  let closed = 0;
  const events = internal.scopedBackendEvents();
  internal.backend = { close: () => { closed++; events.processEnded(); } } as AgentBackend;
  agent.state.queued = 2;
  agent.reconfigure();
  assert.equal(closed, 0, 'do not cut off a running turn');
  events.turnEnded(null);
  assert.equal(closed, 0, 'the queued input must also survive');
  events.turnEnded(null);
  assert.equal(closed, 1);
  assert.equal(internal.backend, null);
  assert.equal(agent.state.queued, 0);
  const before = { ...agent.state };
  events.failed(new Error('late failure from old harness'));
  events.sessionReady('stale-session');
  assert.deepEqual(agent.state, before);
});

test('idle settings take effect immediately without creating an unsolicited turn', () => {
  const agent = new WorkspaceAgent('settings-idle-test', {} as Fleet, () => {});
  const internal = agent as unknown as { backend: AgentBackend | null };
  let closed = 0;
  internal.backend = { close: () => { closed++; } } as AgentBackend;
  agent.reconfigure();
  assert.equal(closed, 1);
  assert.equal(agent.state.queued, 0);
  assert.equal(internal.backend, null);
});

test('workspace handoff retains recent dialogue while skipping binary and tool payloads', () => {
  const file = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'handoff-')), 'transcript.jsonl');
  fs.writeFileSync(file, [
    'partial-json',
    JSON.stringify({ type: 'user', message: { content: 'Continue my existing task' } }),
    JSON.stringify({ type: 'assistant', message: { content: [{ type: 'text', text: 'The implementation is done; test next.' }, { type: 'tool_use', input: { large: 'omit this' } }] } }),
    JSON.stringify({ type: 'user', message: { content: [{ type: 'image', source: { data: 'binary-data' } }] } }),
  ].join('\n'));
  assert.equal(transcriptHandoff(file), 'user: Continue my existing task\n\nassistant: The implementation is done; test next.');
});

test('SDK switching drains batched turns and holds new user messages and reports for the replacement', async () => {
  const agent = new WorkspaceAgent('sdk-drain-test', {} as Fleet, () => {});
  const internal = agent as unknown as { backend: AgentBackend | null; scopedBackendEvents(): BackendEvents; start(): void; pushes: Promise<unknown> };
  const events = internal.scopedBackendEvents();
  let closed = 0;
  const delivered: string[] = [];
  internal.backend = { kind: 'sdk', close: () => { closed++; } } as AgentBackend;
  internal.start = () => { internal.backend = {
    kind: 'acpx', supportsImages: false,
    pushUser: (text: string) => delivered.push(text), pushSystem: (text: string) => delivered.push(text),
  } as unknown as AgentBackend; };
  agent.state.queued = 9; // The SDK batched older reports; one result is not one input.
  agent.reconfigure();
  agent.send('new user message');
  agent.report('new report');
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(closed, 1);
  assert.deepEqual(delivered, []);
  events.turnEnded(null);
  events.processEnded();
  await internal.pushes;
  assert.equal(agent.state.queued, 2, 'only the two new inputs remain outstanding');
  assert.equal(delivered[0], 'new user message');
  assert.match(delivered[1]!, /new report/);
});

test('the handoff stays with its session, so a resume after the idle shutdown still has it', () => {
  saveAgentSession('handoff-test', 's1', '/repo', 'sdk', 'earlier talk');
  assert.equal(agentSession('handoff-test')?.handoff, 'earlier talk');
  saveAgentSession('handoff-test', 's2', '/repo', 'sdk');
  assert.equal(agentSession('handoff-test')?.handoff, null);
  assert.equal(chainHandoff(null, 'b'), 'b');
  assert.equal(chainHandoff('a', 'b'), 'a\n\nb');
  assert.ok(chainHandoff('a'.repeat(60_000), 'latest').endsWith('latest'));
});

test('the app is told it is switching, what it waits on, and when it has stalled; it is never forced', () => {
  const agent = new WorkspaceAgent('config-state-test', {} as Fleet, () => {});
  const internal = agent as unknown as { backend: AgentBackend | null; switchingSince: number | null; pending: Map<string, unknown> };
  internal.backend = { kind: 'acpx', close: () => {} } as AgentBackend;
  agent.state.queued = 1;
  agent.reconfigure();
  agent.state.queued = 1;
  assert.equal(agent.state.config?.phase, 'switching');
  assert.equal(agent.state.config?.waitingOn, 'turn');
  internal.pending.set('card', {});
  (agent as unknown as { set(p: object): void }).set({});
  assert.equal(agent.state.config?.waitingOn, 'approval', 'an open approval holds the switch, and says so');
  internal.switchingSince = Date.now() - WorkspaceAgent.DRAIN_STALL_MS - 1;
  (agent as unknown as { set(p: object): void }).set({});
  assert.equal(agent.state.config?.stalled, true);
  assert.equal(internal.backend !== null, true, 'a stalled switch still does not cut the turn');
  internal.pending.clear();
  agent.state.queued = 1;
  (agent as unknown as { scopedBackendEvents(): BackendEvents }).scopedBackendEvents().turnEnded(null);
  assert.equal(agent.state.config?.phase, 'current');
});

test('a config that fails before its first good turn restores the last good one and says so', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'shephrd-fallback-'));
  const prev = config.dataDir;
  config.dataDir = dir;
  try {
    fs.writeFileSync(path.join(dir, 'orchestrator-harness.json'), '{"driver":"sdk"}');
    recordGood();
    fs.writeFileSync(path.join(dir, 'orchestrator-harness.json'), '{"driver":"acpx","harness":"codex"}');
    const agent = new WorkspaceAgent('fallback-test', {} as Fleet, () => {});
    const internal = agent as unknown as { unprovenConfig: boolean; fallBack(e: Error): boolean };
    internal.unprovenConfig = true;
    assert.equal(internal.fallBack(new Error('codex login required')), true);
    assert.equal(fs.readFileSync(path.join(dir, 'orchestrator-harness.json'), 'utf8'), '{"driver":"sdk"}');
    (agent as unknown as { set(p: object): void }).set({});
    assert.equal(agent.state.config?.phase, 'failed');
    assert.match(agent.state.config?.error ?? '', /codex login required/);
    assert.equal(internal.fallBack(new Error('again')), false, 'only the first failure on a new config falls back');
  } finally {
    config.dataDir = prev;
  }
});
