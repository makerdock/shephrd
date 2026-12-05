import readline from 'node:readline';

/**
 * The Workspace agent's tools as a stdio MCP server, for the acpx backend (docs/plans/orchestrator-harness.md).
 * acpx starts it inside the orchestrator's session (`--mcp-config`, written by the acpx driver) with
 * `SHEPHRD_WORKSPACE_ID` pinning the Workspace, and every tool is one call to Shephrd's own HTTP API on
 * `127.0.0.1:$SHEPHRD_PORT` — `GET/POST /api/workspaces/:id/agent/tools…` (workspace-agent/routes.ts), where the
 * in-process tool context lives. Writes carry `X-Shephrd: 1` like the web app's, so `http/guard.ts` treats them
 * the same way. This file is its own process: it imports nothing from the server.
 *
 * Unlike pa/mcp.ts the tool list is not hardcoded here: the ~31 orchestrator tools are defined once in
 * orchestrator-tools.ts and the list is fetched from the server, so this proxy can never drift from them.
 *
 * MCP over stdio is newline-delimited JSON-RPC 2.0; only `initialize`, `ping`, `tools/list` and `tools/call` matter.
 */

const PORT = Number(process.env.SHEPHRD_PORT ?? 4848);
const WORKSPACE = process.env.SHEPHRD_WORKSPACE_ID ?? '';
// An agent with no Workspace (the Supervisor) names its own tools route.
const TOOLS_PATH = process.env.SHEPHRD_TOOLS_PATH ?? `/workspaces/${encodeURIComponent(WORKSPACE)}/agent/tools`;
const BASE = `http://127.0.0.1:${PORT}/api${TOOLS_PATH}`;
const PROTOCOL = '2025-06-18';

interface ListedTool {
  name: string;
  description: string;
  inputSchema: Record<string, unknown>;
}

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

/** The server's tool catalog, fetched once: the tools never change within a server run. */
let catalog: Promise<ListedTool[]> | null = null;
function tools(): Promise<ListedTool[]> {
  return (catalog ??= api('GET', '').then((j) => (j as { tools: ListedTool[] }).tools));
}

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
        instructions: "Shephrd's own tools for the Workspace agent. Use them before the raw shell or the herdr CLI.",
      };
    case 'ping':
      return {};
    case 'tools/list':
      return { tools: await tools() };
    case 'tools/call': {
      const name = req.params?.name ?? '';
      const known = await tools().catch(() => [] as ListedTool[]);
      if (!known.some((t) => t.name === name)) throw Object.assign(new Error(`Unknown tool ${name}`), { code: -32602 });
      try {
        // The server already answers in the MCP shape (content/isError), validation failures included.
        const out = (await api('POST', '/call', { name, arguments: req.params?.arguments ?? {} })) as { result: unknown };
        return out.result;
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
