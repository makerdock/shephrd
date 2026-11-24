import express, { type Request, type Response } from 'express';
import type { ComposioConnectResponse } from '@shephrd/shared';
import type { Fleet } from '../fleet.ts';
import type { PendingPrompts } from '../prompts/pending.ts';
import { ComposioError } from './client.ts';
import { emptyServer, paneApprover, proxyMcp, type Approver } from './proxy.ts';
import { Composio, composio } from './service.ts';

/**
 * Composio routes (docs/API.md "Composio"). Localhost only, like every route; on the LAN allowlist too (the phone):
 * `GET /composio`, `GET /composio/toolkits` (read-only) and `POST /composio/connect` (makes a sign-in link the phone
 * opens; it changes nothing until the user signs in there). Nothing here ever returns or logs the API key.
 *
 * `/composio/mcp` is the MCP endpoint agents connect to. Who is calling is in its headers:
 * - `X-Shephrd-Agent: <workspaceId>`: a Workspace agent (it always gets the tools once a key is set);
 * - `X-Shephrd-Pane: <pane>`: a Claude Code in herdr, through the shephrd plugin's `.mcp.json`. It gets the tools only
 *   when the pane belongs to a Session or Project of a Workspace that turned them on.
 */

/** The Workspace agent's approval card, registered by the workspace-agent routes (they own the agents). */
let agentApprover: ((workspaceId: string) => Approver | null) | null = null;
export function setAgentApprover(fn: (workspaceId: string) => Approver | null) {
  agentApprover = fn;
}

function fail(res: Response, err: unknown) {
  const status = err instanceof ComposioError ? err.status : 500;
  res.status(status >= 400 && status < 600 ? status : 502).json({ error: (err as Error).message });
}

export function composioRouter(fleet: Fleet, pending: PendingPrompts, svc: Composio = composio, fetchImpl: typeof fetch = fetch) {
  const r = express.Router();
  const open = () => fleet.state.workspaces.map((w) => ({ id: w.id, name: w.name }));

  r.get('/composio', async (_req, res) => {
    res.json(await svc.status(open()));
  });

  r.put('/composio/key', async (req, res) => {
    const key = (req.body as { apiKey?: unknown } | undefined)?.apiKey;
    if (typeof key !== 'string') return void res.status(400).json({ error: 'apiKey is required' });
    try {
      await svc.setKey(key);
      res.json(await svc.status(open()));
    } catch (err) {
      fail(res, err);
    }
  });

  r.delete('/composio/key', async (_req, res) => {
    try {
      svc.clearKey();
      res.json(await svc.status(open()));
    } catch (err) {
      fail(res, err);
    }
  });

  r.post('/composio/connect', async (req, res) => {
    const toolkit = (req.body as { toolkit?: unknown } | undefined)?.toolkit;
    if (typeof toolkit !== 'string') return void res.status(400).json({ error: 'toolkit is required' });
    try {
      const out: ComposioConnectResponse = { redirectUrl: await svc.connect(toolkit) };
      res.json(out);
    } catch (err) {
      fail(res, err);
    }
  });

  r.get('/composio/toolkits', async (req, res) => {
    const q = req.query as Record<string, unknown>;
    const str = (v: unknown) => (typeof v === 'string' && v ? v : undefined);
    try {
      const limit = Number(q.limit);
      res.json(await svc.toolkits({ search: str(q.search), cursor: str(q.cursor), limit: Number.isFinite(limit) ? limit : undefined }));
    } catch (err) {
      fail(res, err);
    }
  });

  r.delete('/composio/apps/:toolkit', async (req, res) => {
    try {
      await svc.disconnect(req.params.toolkit);
      res.json(await svc.status(open()));
    } catch (err) {
      fail(res, err);
    }
  });

  r.put('/composio/workspaces/:id', async (req, res) => {
    const on = (req.body as { sessions?: unknown } | undefined)?.sessions;
    if (typeof on !== 'boolean') return void res.status(400).json({ error: 'sessions must be true or false' });
    if (!fleet.state.workspaces.some((w) => w.id === req.params.id)) return void res.status(404).json({ error: 'no such Workspace' });
    svc.setSessions(req.params.id, on);
    res.json(await svc.status(open()));
  });

  r.all('/composio/mcp', async (req: Request, res: Response) => {
    const key = svc.key();
    if (!key) return emptyServer(req, res, 'no Composio API key is set in Shephrd (Settings → Apps, or COMPOSIO_API_KEY in ~/.shephrd/.env).');
    const approve = callerApprover(req, fleet, pending, svc);
    if (typeof approve === 'string') return emptyServer(req, res, approve);
    let mcpUrl: string;
    try {
      mcpUrl = (await svc.session()).mcpUrl;
    } catch (err) {
      return emptyServer(req, res, (err as Error).message);
    }
    await proxyMcp(req, res, { mcpUrl, key, approve, fetchImpl });
  });

  return r;
}

/** Who may use the tools, and how their outward calls are approved; a string says why not. */
function callerApprover(req: Request, fleet: Fleet, pending: PendingPrompts, svc: Composio): Approver | string {
  const agent = req.headers['x-shephrd-agent'];
  if (typeof agent === 'string' && agent) {
    if (!fleet.state.workspaces.some((w) => w.id === agent)) return 'unknown Workspace.';
    return agentApprover?.(agent) ?? 'the Workspace agent is not running.';
  }
  const pane = req.headers['x-shephrd-pane'];
  if (typeof pane !== 'string' || !pane) return 'only Shephrd Sessions get Composio tools.';
  const o = fleet.orchestratorOf(pane);
  if (!o) return 'this pane is not a Shephrd Session.';
  if (!svc.sessionsEnabled(o.workspaceId)) return "this Workspace's Sessions don't have Composio turned on (Settings → Apps).";
  return paneApprover(pending, pane);
}
