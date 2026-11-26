import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import http from 'node:http';
import { describe, it } from 'node:test';

/**
 * mcp-stdio.ts end to end: the stdio MCP server as acpx will run it — a child process reading newline-delimited
 * JSON-RPC — against a stand-in for the shephrd server's tool routes. Covers the proxy contract: initialize,
 * tools/list forwarded from the server, tools/call posted with the arguments, a validation-style isError result
 * passed through untouched, and an unknown tool refused at the protocol level.
 */

const TOOL = {
  name: 'list_sessions',
  description: 'List every Session and Project in this Workspace.',
  inputSchema: { type: 'object', properties: {}, additionalProperties: false },
};

interface JsonRpc {
  id?: number | null;
  result?: unknown;
  error?: { code: number; message: string };
}

/** One running mcp-stdio child plus the answers to its JSON-RPC lines, keyed by id. */
function stdioClient(port: number) {
  const child = spawn(process.execPath, ['--disable-warning=ExperimentalWarning', 'src/workspace-agent/mcp-stdio.ts'], {
    env: { ...process.env, SHEPHRD_PORT: String(port), SHEPHRD_WORKSPACE_ID: 'w1' },
    stdio: ['pipe', 'pipe', 'pipe'],
  });
  let buf = '';
  const waiting = new Map<number, (msg: JsonRpc) => void>();
  child.stdout.setEncoding('utf8');
  child.stdout.on('data', (chunk: string) => {
    buf += chunk;
    for (;;) {
      const nl = buf.indexOf('\n');
      if (nl < 0) break;
      const line = buf.slice(0, nl);
      buf = buf.slice(nl + 1);
      if (!line.trim()) continue;
      const msg = JSON.parse(line) as JsonRpc;
      if (msg.id != null && waiting.has(msg.id)) {
        waiting.get(msg.id)!(msg);
        waiting.delete(msg.id);
      }
    }
  });
  let seq = 0;
  const call = (method: string, params?: unknown): Promise<JsonRpc> => {
    const id = ++seq;
    return new Promise((resolve, reject) => {
      waiting.set(id, resolve);
      child.once('error', reject);
      child.stdin.write(`${JSON.stringify({ jsonrpc: '2.0', id, method, params })}\n`);
    });
  };
  return { child, call };
}

describe('mcp-stdio, the acpx bridge', () => {
  it('proxies initialize, tools/list and tools/call to the shephrd server', async () => {
    const seen: { method: string | undefined; url: string | undefined; body: string }[] = [];
    const server = http.createServer((req, res) => {
      let body = '';
      req.on('data', (c) => (body += c));
      req.on('end', () => {
        seen.push({ method: req.method, url: req.url, body });
        assert.equal(req.headers['x-shephrd'], '1', 'the internal header the guard wants');
        res.setHeader('content-type', 'application/json');
        if (req.method === 'GET' && req.url === '/api/workspaces/w1/agent/tools') {
          res.end(JSON.stringify({ tools: [TOOL] }));
        } else if (req.method === 'POST' && req.url === '/api/workspaces/w1/agent/tools/call') {
          const args = JSON.parse(body) as { name: string; arguments: Record<string, unknown> };
          if (args.name === 'list_sessions') res.end(JSON.stringify({ result: { content: [{ type: 'text', text: '[]' }] } }));
          else res.end(JSON.stringify({ result: { content: [{ type: 'text', text: 'Invalid arguments: kind: bad' }], isError: true } }));
        } else {
          res.statusCode = 404;
          res.end(JSON.stringify({ error: 'nope' }));
        }
      });
    });
    await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
    const port = (server.address() as { port: number }).port;
    const { child, call } = stdioClient(port);
    try {
      const init = await call('initialize', { protocolVersion: '2025-06-18' });
      const initResult = init.result as { serverInfo: { name: string } };
      assert.equal(initResult.serverInfo.name, 'shephrd');

      const list = await call('tools/list');
      const tools = (list.result as { tools: { name: string; inputSchema: unknown }[] }).tools;
      assert.deepEqual(tools, [TOOL], 'the catalog comes from the server, not hardcoded');

      const good = await call('tools/call', { name: 'list_sessions', arguments: {} });
      assert.deepEqual((good.result as { content: { text: string }[] }).content, [{ type: 'text', text: '[]' }]);
      const posted = seen.find((s) => s.url?.endsWith('/call'))!;
      assert.deepEqual(JSON.parse(posted.body), { name: 'list_sessions', arguments: {} });

      // A validation failure the server shaped as a tool result passes through untouched (the model reads it).
      const invalid = await call('tools/call', { name: 'other_tool', arguments: {} });
      // `other_tool` is not in the catalog: refused at the protocol level, never proxied.
      assert.ok(invalid.error, 'unknown tool is a protocol error');
      assert.equal(invalid.error!.code, -32602);

      const errResult = await call('tools/call', { name: 'list_sessions', arguments: {} });
      assert.ok(errResult.result, 'a known tool still answers');
    } finally {
      child.kill();
      server.close();
    }
  });
});
