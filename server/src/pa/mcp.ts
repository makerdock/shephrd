import readline from 'node:readline';
import { redact } from '../redact.ts';

/**
 * Shephrd's tools for the PA, as a stdio MCP server. acpx starts it inside the PA's session (`--mcp-config`,
 * written by `pa.ts`), and every tool is one call to Shephrd's own HTTP API on `127.0.0.1:$SHEPHRD_PORT`
 * (`/api/pa/tools`, see `tools.ts`). Writes carry `X-Shephrd: 1` like the web app's, so `http/guard.ts` treats
 * them the same way. This file is its own process: it imports nothing from the server.
 *
 * MCP over stdio is newline-delimited JSON-RPC 2.0; only `initialize`, `ping`, `tools/list` and `tools/call` matter.
 */

const PORT = Number(process.env.SHEPHRD_PORT ?? 4848);
const BASE = `http://127.0.0.1:${PORT}/api/pa/tools`;
const PROTOCOL = '2025-06-18';

interface Tool {
  name: string;
  description: string;
  inputSchema: { type: 'object'; properties: Record<string, unknown>; required?: string[] };
  call: (args: Record<string, unknown>) => Promise<unknown>;
}

const ORCHESTRATOR = {
  type: 'string',
  description: "The Orchestrator: its id (herdr tab id, e.g. `wH:t85`) or its channel name, both from list_agents.",
};

async function api(method: 'GET' | 'POST', path: string, body?: unknown): Promise<unknown> {
  const res = await fetch(`${BASE}${path}`, {
    method,
    headers: { 'Content-Type': 'application/json', 'X-Shephrd': '1' },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  const json = (await res.json().catch(() => ({}))) as { error?: string };
  if (!res.ok) throw new Error(json.error ?? `Shephrd answered HTTP ${res.status}`);
  return json;
}

const query = (params: Record<string, unknown>) => {
  const q = new URLSearchParams();
  for (const [k, v] of Object.entries(params)) if (v !== undefined && v !== null && v !== '') q.set(k, String(v));
  const s = q.toString();
  return s ? `?${s}` : '';
};

const TOOLS: Tool[] = [
  {
    name: 'list_agents',
    description:
      'List the Workspaces, their Orchestrators (one per herdr tab: channel name, status, needs-you, latest Verdict, Spawn count) and each Orchestrator\'s agents with pane ids. Start here to find who is who.',
    inputSchema: { type: 'object', properties: { workspaceId: { type: 'string', description: 'Only this Workspace (herdr workspace id). Omit for all.' } } },
    call: (a) => api('GET', `/agents${query({ workspaceId: a.workspaceId })}`),
  },
  {
    name: 'read_pane',
    description:
      "Read the live screen of an agent's herdr pane (the last `lines` lines). Pass an Orchestrator to read its Lead agent, or any pane id, a Spawned agent's included.",
    inputSchema: {
      type: 'object',
      properties: {
        orchestrator: ORCHESTRATOR,
        paneId: { type: 'string', description: 'A herdr pane id, e.g. `wH:p12`. Takes precedence over orchestrator.' },
        lines: { type: 'number', description: 'How many lines from the bottom, 10 to 500. Default 120.' },
      },
    },
    call: (a) => api('GET', `/pane${query({ orchestrator: a.orchestrator, paneId: a.paneId, lines: a.lines })}`),
  },
  {
    name: 'send_message',
    description:
      "Send a Message to an Orchestrator: the text is submitted into its Lead agent's pane as a prompt (or the Co-located agent named by `agent`). It is announced in the Workspace's Group chat.",
    inputSchema: {
      type: 'object',
      properties: {
        orchestrator: ORCHESTRATOR,
        text: { type: 'string', description: 'The Message.' },
        agent: { type: 'string', description: "A Co-located agent's @handle. Omit for the Lead agent." },
      },
      required: ['orchestrator', 'text'],
    },
    call: (a) => api('POST', '/message', a),
  },
  {
    name: 'send_revive_request',
    description:
      "Send an Orchestrator the standard Revive request, verbatim: it checks its own Spawned agents and revives the broken ones. Refused while its Lead agent is blocked. It is announced in the Workspace's Group chat.",
    inputSchema: { type: 'object', properties: { orchestrator: ORCHESTRATOR }, required: ['orchestrator'] },
    call: (a) => api('POST', '/revive', a),
  },
  {
    name: 'post_update',
    description:
      "Post an Update in the Workspace's Group chat on an Orchestrator's behalf: `progress` (its fleet progress moved), `needs-you` (it is waiting on the user) or `run-done` (its Fleet run finished).",
    inputSchema: {
      type: 'object',
      properties: {
        orchestrator: ORCHESTRATOR,
        kind: { type: 'string', enum: ['progress', 'needs-you', 'run-done'] },
        text: { type: 'string', description: 'One short line.' },
        detail: { type: 'string', description: 'Optional preformatted excerpt, e.g. the question it is asking.' },
      },
      required: ['orchestrator', 'kind', 'text'],
    },
    call: (a) => api('POST', '/update', a),
  },
];

interface Request {
  jsonrpc: '2.0';
  id?: number | string | null;
  method?: string;
  params?: { protocolVersion?: string; name?: string; arguments?: Record<string, unknown> };
}

function send(msg: unknown) {
  process.stdout.write(`${JSON.stringify(msg)}\n`);
}

async function handle(req: Request): Promise<unknown> {
  switch (req.method) {
    case 'initialize':
      return {
        protocolVersion: req.params?.protocolVersion ?? PROTOCOL,
        capabilities: { tools: {} },
        serverInfo: { name: 'shephrd', version: '0.1.0' },
        instructions: "Shephrd's own tools. Use them before the raw shell or the herdr CLI.",
      };
    case 'ping':
      return {};
    case 'tools/list':
      return { tools: TOOLS.map(({ name, description, inputSchema }) => ({ name, description, inputSchema })) };
    case 'tools/call': {
      const tool = TOOLS.find((t) => t.name === req.params?.name);
      if (!tool) throw Object.assign(new Error(`Unknown tool ${req.params?.name}`), { code: -32602 });
      try {
        const out = (await tool.call(req.params?.arguments ?? {})) as { paneId?: string; text?: unknown };
        // A pane's screen reads best as itself; everything else as compact JSON.
        const text = typeof out.text === 'string' && out.paneId ? `Pane ${out.paneId}, last lines:\n${out.text}` : JSON.stringify(out);
        return { content: [{ type: 'text', text: redact(text) }] };
      } catch (err) {
        // A tool failure is a result the model reads, not a protocol error.
        return { content: [{ type: 'text', text: (err as Error).message }], isError: true };
      }
    }
    default:
      throw Object.assign(new Error(`Method not found: ${req.method}`), { code: -32601 });
  }
}

/** Calls still answering; stdin closing must not cut them off. */
const inflight = new Set<Promise<void>>();

const rl = readline.createInterface({ input: process.stdin });
rl.on('line', (line) => {
  if (!line.trim()) return;
  let req: Request;
  try {
    req = JSON.parse(line) as Request;
  } catch {
    return send({ jsonrpc: '2.0', id: null, error: { code: -32700, message: 'Parse error' } });
  }
  // Notifications (no id) need no answer.
  if (req.id === undefined || req.id === null) return;
  const done = handle(req).then(
    (result) => send({ jsonrpc: '2.0', id: req.id, result }),
    (err: Error & { code?: number }) => send({ jsonrpc: '2.0', id: req.id, error: { code: err.code ?? -32603, message: err.message } }),
  );
  inflight.add(done);
  void done.finally(() => inflight.delete(done));
});
rl.on('close', () => void Promise.allSettled([...inflight]).then(() => process.exit(0)));
