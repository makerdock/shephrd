import express from 'express';
import type { Fleet } from '../fleet.ts';
import { ScopeError, resolveCaller } from '../hierarchy/scope.ts';
import { readAudit } from './audit.ts';
import { type HostCli, type HostCliCaller } from './service.ts';

/**
 * `POST /api/mcp/host-cli {tool, args, cwd?}` (localhost only, `X-Shephrd-Pane`, through `http/guard.ts`, like every
 * `/mcp/*` route): a cloud Session's box asks for a CLI of the server's logged-in tools (hostcli/service.ts). The box's
 * call handler (`cloud/calls.ts`) reaches it on loopback as the mirror pane. `GET /api/host-cli/audit` is the log.
 * Neither is on the LAN allowlist.
 */
export function hostCliRouter(fleet: Pick<Fleet, 'orchestratorOf' | 'workspaceOf'>, service: HostCli) {
  const r = express.Router();

  r.post('/mcp/host-cli', async (req, res) => {
    try {
      const pane = req.headers['x-shephrd-pane'];
      const c = resolveCaller(fleet as Fleet, typeof pane === 'string' ? pane : undefined);
      const caller: HostCliCaller = {
        session: c.orchestrator.name,
        sessionId: c.orchestrator.id,
        paneId: c.paneId,
        workspaceId: c.workspace.id,
        workspaceName: c.workspace.name,
        root: c.workspace.root,
        cloud: !!c.orchestrator.session?.cloud,
      };
      const out = await service.call(caller, { tool: req.body?.tool, args: req.body?.args, cwd: req.body?.cwd });
      res.status(out.status).json(out.body);
    } catch (err) {
      res.status(err instanceof ScopeError ? err.status : 500).json({ error: (err as Error).message });
    }
  });

  /** The newest calls, newest first: `?limit=` (default 100, at most 500). */
  r.get('/host-cli/audit', (req, res) => {
    const n = Number(req.query.limit);
    res.json({ entries: readAudit(Number.isFinite(n) && n > 0 ? Math.min(n, 500) : 100) });
  });

  return r;
}
