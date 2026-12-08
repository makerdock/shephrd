import http from 'node:http';
import type { AddressInfo } from 'node:net';
import { RUN_COMMAND_RULE, buildSystemPrompt } from '../workspace-agent/agent.ts';
import { orchestratorTools, toolJsonSchema, type OrchestratorToolContext } from '../workspace-agent/orchestrator-tools.ts';
import { DEFAULT_PLAYBOOK } from '../playbook/default.ts';
import type { Fleet } from '../fleet.ts';

/**
 * A stand-in for the shephrd server's three eve routes, for the Workspace agent's reply evals (eve-agent/evals/,
 * `npm run eval -w @shephrd/eve-agent`). The eve app reads its instructions and tool catalog from the server every turn
 * and forwards each tool call to it (eve-agent/agent/instructions.ts, tools/shephrd.ts); the evals point it here instead.
 *
 * What is real: the system prompt (`buildSystemPrompt` over the default playbook, plus the shell rule) and the tool
 * catalog (every orchestrator tool's name, description and JSON Schema). What is fixed: each tool's result. A case is
 * the Workspace id the eval sends as `X-Shephrd-Workspace`, so one host serves every case with its own fixtures. A tool
 * a case gives no result for answers with an error the model reads, like any failed tool. Nothing here touches the
 * real server's state, and it listens on loopback only.
 */

export interface EvalCase {
  /** Tool name → its fixed result text, or a function of the call's arguments. */
  tools: Record<string, string | ((args: Record<string, unknown>) => string)>;
}

export interface EvalCall {
  caseId: string;
  tool: string;
  args: unknown;
}

export interface EvalHost {
  port: number;
  /** Every tool call the eve app forwarded, in order. */
  calls: EvalCall[];
  close(): Promise<void>;
}

const EVAL_WORKSPACE_NAME = 'shephrd-eval';

/** What the Workspace agent is told on the eve driver, with the default playbook. Pure. */
export function evalInstructions(root: string): string {
  return `${buildSystemPrompt({ name: EVAL_WORKSPACE_NAME, root }, DEFAULT_PLAYBOOK)}\n\n${RUN_COMMAND_RULE}`;
}

/** The orchestrator tool catalog as `GET …/agent/tools` serves it. Pure: the tools are only described, never run. */
export function evalToolCatalog(): { name: string; description: string; inputSchema: Record<string, unknown> }[] {
  const ctx: OrchestratorToolContext = {
    workspaceId: 'eval',
    fleet: {} as Fleet,
    ws: () => {
      throw new Error('tools are not run in the eval host');
    },
    findSession: () => undefined,
    activity: () => null,
    report: () => {},
  };
  return orchestratorTools(ctx).map((t) => ({ name: t.name, description: t.description, inputSchema: toolJsonSchema(t.schema) }));
}

/** One tool call's MCP result for a case: the fixture, or an error naming the tool. Pure. */
export function evalToolResult(fixture: EvalCase | undefined, name: string, args: unknown): { content: { type: 'text'; text: string }[]; isError?: true } {
  const f = fixture?.tools[name];
  if (f === undefined) return { content: [{ type: 'text', text: `${name} is not available in this eval` }], isError: true };
  const text = typeof f === 'function' ? f((args ?? {}) as Record<string, unknown>) : f;
  return { content: [{ type: 'text', text }] };
}

const ROUTE = /^\/api\/workspaces\/([^/]+)\/agent\/(eve\/context|tools|tools\/call)$/;

/** Start the host on a free loopback port. `secret` is what the eve app sends in `X-Shephrd-Eve`; `cwd` an existing folder for its sandbox. */
export async function startEvalHost(cases: Record<string, EvalCase>, secret: string, cwd: string): Promise<EvalHost> {
  const calls: EvalCall[] = [];
  const catalog = evalToolCatalog();
  const instructions = evalInstructions(cwd);
  const send = (res: http.ServerResponse, status: number, body: unknown) => {
    res.writeHead(status, { 'content-type': 'application/json' }).end(JSON.stringify(body));
  };
  const server = http.createServer((req, res) => {
    const match = ROUTE.exec((req.url ?? '').split('?')[0] ?? '');
    if (!match || req.headers['x-shephrd-eve'] !== secret) return send(res, 404, { error: 'not found' });
    const caseId = decodeURIComponent(match[1] ?? '');
    const route = match[2];
    if (route === 'eve/context') return send(res, 200, { instructions, cwd });
    if (route === 'tools') return send(res, 200, { tools: catalog });
    let body = '';
    req.on('data', (c) => (body += c));
    req.on('end', () => {
      let call: { name?: unknown; arguments?: unknown } = {};
      try {
        call = JSON.parse(body || '{}');
      } catch {
        return send(res, 400, { error: 'invalid JSON' });
      }
      const name = typeof call.name === 'string' ? call.name : '';
      calls.push({ caseId, tool: name, args: call.arguments });
      send(res, 200, { result: evalToolResult(cases[caseId], name, call.arguments) });
    });
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  return {
    port: (server.address() as AddressInfo).port,
    calls,
    close: () => new Promise((resolve) => server.close(() => resolve())),
  };
}
