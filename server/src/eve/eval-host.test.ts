import assert from 'node:assert/strict';
import { after, describe, it } from 'node:test';
import { evalInstructions, evalToolCatalog, evalToolResult, startEvalHost, type EvalHost } from './eval-host.ts';

/** The stand-in server the Workspace agent's reply evals (eve-agent/evals/) run against: no model, no network. */

describe('eval host content', () => {
  it('serves the real system prompt: hard rules, ui rule, ask_decision rule, shell rule', () => {
    const p = evalInstructions('/w');
    for (const needle of ['ask_decision', '```ui', '[report]', 'merge', 'run_command']) assert.ok(p.includes(needle), `prompt mentions ${needle}`);
  });

  it('serves every tool the evals rely on, with JSON Schemas', () => {
    const names = new Map(evalToolCatalog().map((t) => [t.name, t]));
    for (const n of ['list_sessions', 'ask_decision', 'answer_question', 'merge_pr', 'run_command']) assert.ok(names.has(n), `${n} is in the catalog`);
    assert.equal(names.get('ask_decision')!.inputSchema.type, 'object');
  });

  it('answers a case\'s tools with their fixtures and any other tool with an error', () => {
    const fixture = { tools: { a: 'one', b: (args: Record<string, unknown>) => `got ${args.x}` } };
    assert.deepEqual(evalToolResult(fixture, 'a', {}), { content: [{ type: 'text', text: 'one' }] });
    assert.equal(evalToolResult(fixture, 'b', { x: 7 }).content[0]!.text, 'got 7');
    const missing = evalToolResult(fixture, 'c', {});
    assert.equal(missing.isError, true);
    assert.match(missing.content[0]!.text, /not available in this eval/);
    assert.equal(evalToolResult(undefined, 'a', {}).isError, true);
  });
});

describe('eval host over HTTP', () => {
  let host: EvalHost | undefined;
  after(() => host?.close());

  it('routes by workspace id, checks the secret, and records tool calls', async () => {
    host = await startEvalHost({ w1: { tools: { list_sessions: '[]' } } }, 's3cret', '/w');
    const url = (rest: string) => `http://127.0.0.1:${host!.port}/api/workspaces/w1/agent/${rest}`;
    const h = { 'x-shephrd-eve': 's3cret', 'content-type': 'application/json' };

    assert.equal((await fetch(url('tools'))).status, 404, 'no secret, no answer');
    const ctx = (await (await fetch(url('eve/context'), { headers: h })).json()) as { instructions: string; cwd: string };
    assert.equal(ctx.instructions, evalInstructions('/w'));
    const tools = (await (await fetch(url('tools'), { headers: h })).json()) as { tools: unknown[] };
    assert.ok(tools.tools.length >= 25);

    const call = (await (await fetch(url('tools/call'), { method: 'POST', headers: h, body: JSON.stringify({ name: 'list_sessions', arguments: {} }) })).json()) as { result: { content: { text: string }[] } };
    assert.equal(call.result.content[0]!.text, '[]');
    assert.deepEqual(host.calls, [{ caseId: 'w1', tool: 'list_sessions', args: {} }]);
  });
});
