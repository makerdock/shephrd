import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import type { Fleet } from '../fleet.ts';
import { CloudError } from '../cloud/lifecycle.ts';
import { chooseRunner } from '../cloud/default-runner.ts';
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

describe('spawn_session runner order', () => {
  const messages: string[] = [];
  const spawned: Array<Record<string, unknown>> = [];
  const mk = (spawn: (o: Record<string, unknown>) => Promise<unknown>, admit?: unknown) =>
    orchestratorTools(
      { ...ctx, ws: () => ({ id: 'w1', name: 'W', root: '/r' }) as never, report: (m) => void messages.push(m) },
      {
        // The real chooser, with the repo facts a Workspace with a GitHub origin gives.
        resolveRunner: (async (_ws: unknown, o: Record<string, unknown>) => chooseRunner({ ...(o as object), enabled: true, repo: 'o/r', committed: true, reason: o.runnerReason as string | undefined })) as never,
        spawn: ((_ws: unknown, o: Record<string, unknown>) => spawn(o)) as never,
        admit: (admit ?? (async (_rec: unknown, start: () => Promise<unknown>) => start())) as never,
        send: (() => ({})) as never,
        close: (() => ({})) as never,
        reopen: (() => ({})) as never,
      },
    ).find((t) => t.name === 'spawn_session')!;
  const args = { title: 'T', kind: 'feature', prompt: 'p', request: 'r', outcome: 'pr' };
  const settle = () => new Promise((r) => setTimeout(r, 20));

  it('local without a localReason goes to Instabox and the result carries the note', async () => {
    spawned.length = 0;
    const t = mk(async (o) => (spawned.push(o), { ok: true }));
    const out = JSON.parse((await t.run({ ...args, title: 'T-reroute', runner: 'local' })).content.map((c) => ('text' in c ? c.text : '')).join(''));
    await settle();
    assert.equal(out.runner, 'cloud');
    assert.match(out.runnerNote, /needs a localReason/);
    assert.equal(spawned[0]!.runner, 'cloud');
    assert.equal(spawned[0]!.runnerCode, 'rerouted');
  });

  it('local with a localReason stays local and stores the code', async () => {
    spawned.length = 0;
    const t = mk(async (o) => (spawned.push(o), { ok: true }));
    await t.run({ ...args, title: 'T-local', runner: 'local', localReason: 'user-asked', runnerReason: 'asked for this Mac' });
    await settle();
    assert.equal(spawned[0]!.runner, 'local');
    assert.equal(spawned[0]!.runnerCode, 'user-asked');
  });

  it('a 429 from the cloud caps falls back to local with "Instabox at capacity"', async () => {
    spawned.length = 0;
    messages.length = 0;
    const t = mk(async (o) => {
      spawned.push(o);
      if (o.runner === 'cloud') throw new CloudError(429, 'cloud caps: 3 boxes at once');
      return { orchestratorId: 't1' };
    });
    await t.run({ ...args, title: 'T-cap' });
    await settle();
    assert.deepEqual(spawned.map((o) => o.runner), ['cloud', 'local']);
    assert.equal(spawned[1]!.runnerReason, 'Instabox at capacity');
    assert.equal(spawned[1]!.runnerCode, 'instabox-at-capacity');
    assert.equal(spawned[1]!.runnerBy, 'server-fallback');
    assert.match(messages.join('\n'), /Instabox at capacity/);
  });

  it('another cloud error is not a capacity fallback', async () => {
    spawned.length = 0;
    messages.length = 0;
    const t = mk(async (o) => {
      spawned.push(o);
      throw new CloudError(502, 'box failed to start');
    });
    await t.run({ ...args, title: 'T-fail' });
    await settle();
    assert.deepEqual(spawned.map((o) => o.runner), ['cloud']);
    assert.match(messages.join('\n'), /could not start/);
  });

  it('needsMac: true with no Swift work is refused with what counts, and needsMac: false is not', async () => {
    const t = mk(async () => ({ ok: true }));
    await assert.rejects(t.run({ ...args, title: 'T-mac', needsMac: true, prompt: 'Update the README', request: 'docs' }), /needsMac: true was refused.*needsMac: false/s);
    const ok = await t.run({ ...args, title: 'T-mac2', needsMac: false, prompt: 'Update the README', request: 'docs' });
    assert.match(JSON.stringify(ok), /accepted/);
  });
});
