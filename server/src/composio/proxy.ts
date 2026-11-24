import { Readable } from 'node:stream';
import type { Request, Response } from 'express';
import type { PendingPrompts } from '../prompts/pending.ts';
import { redact } from '../redact.ts';
import { ComposioClient } from './client.ts';
import { classify, type GateVerdict } from './gate.ts';

/**
 * The Composio MCP endpoint agents connect to (`/api/composio/mcp`, streamable HTTP): a pass-through to the user's
 * Composio session MCP server that adds the API key on the way out and holds every outward call for the user's OK.
 *
 * - The key never leaves the server: agents get a localhost URL, Shephrd adds `x-api-key` to the upstream request.
 * - `tools/call` goes through `classify` (gate.ts). A call that sends, posts, writes or deletes waits for an approval
 *   (`Approver`): a Needs-you permission card on the calling Session's pane, or the Workspace agent's approval card. A
 *   "no", a timeout or a dropped connection answers the agent with an error result; nothing reaches Composio.
 * - A caller that isn't allowed the tools (no key, a pane outside Shephrd, a Session whose Workspace hasn't turned them
 *   on) gets a tiny local MCP server with no tools, so its Claude Code shows no failed server and no tools.
 */

export type Approval = { ok: true } | { ok: false; message: string };
export type Approver = (v: GateVerdict, signal: AbortSignal) => Promise<Approval>;

/** Headers passed through to Composio (and back). */
const UP_HEADERS = ['accept', 'content-type', 'mcp-session-id', 'mcp-protocol-version', 'last-event-id'];
const DOWN_HEADERS = ['content-type', 'mcp-session-id', 'mcp-protocol-version', 'cache-control'];

type RpcMessage = { jsonrpc?: string; id?: string | number | null; method?: string; params?: Record<string, unknown> };

const rpcResult = (id: RpcMessage['id'], result: unknown) => ({ jsonrpc: '2.0', id: id ?? null, result });
const rpcError = (id: RpcMessage['id'], code: number, message: string) => ({ jsonrpc: '2.0', id: id ?? null, error: { code, message } });

/** An MCP server with no tools, for callers that don't get Composio. Handles one JSON-RPC message (or a batch). */
export function emptyServer(req: Request, res: Response, why: string) {
  if (req.method === 'DELETE') return void res.status(200).end();
  if (req.method !== 'POST') return void res.status(405).set('Allow', 'POST').end();
  const answer = (m: RpcMessage) => {
    if (m.id === undefined || m.id === null) return null; // a notification
    switch (m.method) {
      case 'initialize':
        return rpcResult(m.id, {
          protocolVersion: typeof m.params?.protocolVersion === 'string' ? m.params.protocolVersion : '2025-06-18',
          capabilities: { tools: { listChanged: false } },
          serverInfo: { name: 'shephrd-composio', version: '1.0.0' },
          instructions: `Composio is not available here: ${why}`,
        });
      case 'tools/list':
        return rpcResult(m.id, { tools: [] });
      case 'ping':
        return rpcResult(m.id, {});
      default:
        return rpcError(m.id, -32601, `Composio is not available here: ${why}`);
    }
  };
  const body = req.body as RpcMessage | RpcMessage[] | undefined;
  const out = Array.isArray(body) ? body.map(answer).filter(Boolean) : body ? answer(body) : null;
  if (!out || (Array.isArray(out) && !out.length)) return void res.status(202).end();
  res.status(200).type('application/json').send(JSON.stringify(out));
}

/** Forwards the request to the Composio session MCP URL with the key, streaming the answer (JSON or SSE) back. */
async function forward(req: Request, res: Response, mcpUrl: string, key: string, body: unknown, fetchImpl: typeof fetch) {
  const headers: Record<string, string> = { ...ComposioClient.keyHeaders(key) };
  for (const h of UP_HEADERS) {
    const v = req.headers[h];
    if (typeof v === 'string') headers[h] = v;
  }
  if (req.method === 'POST') headers['content-type'] = 'application/json';
  const ctl = new AbortController();
  res.on('close', () => ctl.abort());
  let up: globalThis.Response;
  try {
    up = await fetchImpl(mcpUrl, { method: req.method, headers, body: req.method === 'POST' ? JSON.stringify(body ?? {}) : undefined, signal: ctl.signal });
  } catch (err) {
    if (ctl.signal.aborted) return;
    const id = (body as RpcMessage | undefined)?.id;
    return void res.status(502).type('application/json').send(JSON.stringify(rpcError(id, -32603, redact(`Composio is unreachable: ${(err as Error).message}`))));
  }
  res.status(up.status);
  for (const h of DOWN_HEADERS) {
    const v = up.headers.get(h);
    if (v) res.setHeader(h, v);
  }
  if (!up.body) return void res.end();
  Readable.fromWeb(up.body as import('node:stream/web').ReadableStream).on('error', () => res.end()).pipe(res);
}

/**
 * Handles one request from an agent allowed the tools. A `tools/call` that the gate says must ask waits for `approve`;
 * everything else (initialize, tools/list, reads, the GET event stream) goes straight through.
 */
export async function proxyMcp(
  req: Request,
  res: Response,
  opts: { mcpUrl: string; key: string; approve: Approver; fetchImpl?: typeof fetch },
): Promise<void> {
  const fetchImpl = opts.fetchImpl ?? fetch;
  const body = req.body as RpcMessage | RpcMessage[] | undefined;
  if (req.method === 'POST' && Array.isArray(body)) {
    if (body.some((m) => m.method === 'tools/call')) {
      return void res.status(200).type('application/json').send(JSON.stringify(body.filter((m) => m.id != null).map((m) => rpcError(m.id, -32600, 'Shephrd does not batch Composio tool calls: send them one at a time.'))));
    }
  }
  const call = req.method === 'POST' && body && !Array.isArray(body) && body.method === 'tools/call' ? body : null;
  if (call) {
    const name = String(call.params?.name ?? '');
    const verdict = classify(name, call.params?.arguments);
    if (verdict.ask) {
      const ctl = new AbortController();
      const onClose = () => {
        if (!res.writableEnded) ctl.abort();
      };
      req.on('close', onClose);
      let approval: Approval;
      try {
        approval = await opts.approve(verdict, ctl.signal);
      } catch (err) {
        approval = { ok: false, message: `Could not ask the user: ${(err as Error).message}` };
      } finally {
        req.off('close', onClose);
      }
      if (ctl.signal.aborted) return;
      if (!approval.ok) {
        const text = `Not sent: ${approval.message} Nothing reached ${verdict.slugs.join(', ') || name}.`;
        return void res.status(200).type('application/json').send(JSON.stringify(rpcResult(call.id, { content: [{ type: 'text', text }], isError: true })));
      }
    }
  }
  await forward(req, res, opts.mcpUrl, opts.key, body, fetchImpl);
}

/** How long an outward call waits for the user before it is refused (10 minutes; `SHEPHRD_COMPOSIO_APPROVAL_S`). */
export function approvalWaitMs(env: NodeJS.ProcessEnv = process.env): number {
  const s = Number(env.SHEPHRD_COMPOSIO_APPROVAL_S);
  return Number.isFinite(s) && s > 0 ? Math.min(s, 3600) * 1000 : 600_000;
}

/**
 * Asks on a Session's pane: a permission card (prompts/pending.ts, the same one its PermissionRequest hook shows) that
 * the Mac or iPhone answers. Polls like the hook does, so the card stays live exactly while this call waits.
 */
export function paneApprover(pending: PendingPrompts, paneId: string, waitMs = approvalWaitMs()): Approver {
  return async (v, signal) => {
    const p = pending.open({ hook_event_name: 'PermissionRequest', tool_name: 'Composio', tool_input: { title: v.title, detail: v.detail } }, paneId, waitMs);
    if (!p) return { ok: false, message: 'Shephrd could not show the approval card.' };
    const deadline = Date.now() + waitMs;
    const stop = () => pending.close(p.id);
    signal.addEventListener('abort', stop);
    try {
      while (Date.now() < deadline && !signal.aborted) {
        const r = await pending.poll(p.id, Math.min(20_000, Math.max(1, deadline - Date.now())));
        if (r === 'gone') return { ok: false, message: 'The approval card was withdrawn (answered elsewhere or the turn moved on).' };
        if (r === 'pending') continue;
        if (r.kind === 'permission' && r.behavior === 'allow') return { ok: true };
        return { ok: false, message: r.kind === 'permission' && r.behavior === 'deny' ? r.message : 'The user said no.' };
      }
      return { ok: false, message: signal.aborted ? 'The call was cancelled.' : 'Nobody approved it in time.' };
    } finally {
      signal.removeEventListener('abort', stop);
      stop();
    }
  };
}
