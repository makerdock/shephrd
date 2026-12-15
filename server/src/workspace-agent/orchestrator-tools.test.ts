import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import type { Fleet } from '../fleet.ts';
import { orchestratorTools, parseToolArgs, toolJsonSchema, type OrchestratorToolContext } from './orchestrator-tools.ts';

/**
 * The harness-neutral tool surface (orchestrator-tools.ts) as the acpx backend consumes it: every schema must
 * convert to a JSON Schema the harness can validate against (the stdio bridge, mcp-stdio.ts), and `parseToolArgs`
 * re-validates what the harness sends. The ctx here is a stub — the tools are only defined, never run.
 */

const ctx: OrchestratorToolContext = {
  workspaceId: 'w1',
  fleet: {} as Fleet,
  ws: () => {
    throw new Error('not in this test');
  },
  findSession: () => undefined,
  activity: () => null,
  report: () => {},
};

describe('orchestrator tools, harness-neutral surface', () => {
  const defs = orchestratorTools(ctx);

  it('every tool has a name, a description and a convertible schema', () => {
    assert.ok(defs.length >= 25, `expected the full tool set, got ${defs.length}`);
    const names = new Set<string>();
    for (const t of defs) {
      assert.ok(t.name && !names.has(t.name), `unique name, got ${t.name}`);
      names.add(t.name);
      assert.ok(t.description.length > 20, `${t.name}: a real description`);
      const json = toolJsonSchema(t.schema);
      assert.equal(json.type, 'object', `${t.name}: an object schema`);
      assert.ok(json.properties && typeof json.properties === 'object', `${t.name}: properties present`);
      assert.equal(json.$schema, undefined, `${t.name}: the draft marker is dropped`);
      // It must serialize: the stdio bridge sends it as JSON-RPC.
      JSON.stringify(json);
    }
    for (const expected of ['spawn_session', 'list_sessions', 'send_to_session', 'close_session', 'read_playbook', 'pr_list']) {
      assert.ok(names.has(expected), `${expected} is in the set`);
    }
  });

  it('parseToolArgs fills defaults and passes good arguments through', () => {
    const spawn = defs.find((t) => t.name === 'spawn_session')!;
    const parsed = parseToolArgs(spawn.schema, { title: 'T', kind: 'feature', prompt: 'do it', request: 'the ask' });
    assert.ok(parsed.ok);
    assert.equal(parsed.value.outcome, 'pr', 'the outcome default is filled');
  });

  it('spawn_session takes runnerReason beside runner', () => {
    const spawn = defs.find((t) => t.name === 'spawn_session')!;
    const parsed = parseToolArgs(spawn.schema, { title: 'T', kind: 'feature', prompt: 'p', request: 'r', runner: 'local', runnerReason: 'needs this machine: uses the Simulator' });
    assert.ok(parsed.ok);
    assert.equal(parsed.value.runnerReason, 'needs this machine: uses the Simulator');
  });

  it('parseToolArgs treats {} as the arguments of a schema-less tool', () => {
    const list = defs.find((t) => t.name === 'list_sessions')!;
    const parsed = parseToolArgs(list.schema, undefined);
    assert.ok(parsed.ok);
    assert.deepEqual(parsed.value, {});
  });

  it('parseToolArgs failure is a message the model can correct', () => {
    const spawn = defs.find((t) => t.name === 'spawn_session')!;
    const bad = parseToolArgs(spawn.schema, { title: 'T', kind: 'not-a-kind' });
    assert.equal(bad.ok, false);
    if (!bad.ok) {
      assert.match(bad.error, /kind/, 'the failing field is named');
      assert.match(bad.error, /^Invalid arguments:/);
    }
  });
});
