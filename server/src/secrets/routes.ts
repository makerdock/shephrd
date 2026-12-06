import express, { type Request, type Response } from 'express';
import type { SecretAnswerResult } from '@shephrd/shared';
import type { Fleet } from '../fleet.ts';
import { ScopeError, resolveCaller } from '../hierarchy/scope.ts';
import { SecretError } from './envfile.ts';
import { POLL_MS, allowedRoots, toolResult, type SecretRequests } from './requests.ts';

/**
 * `request_secret` (requests.ts, docs/API.md "Secret requests"). The plugin's MCP tool opens a request and long-polls it
 * on `/mcp/secret*` (localhost only, `X-Shephrd-Pane`, through `http/guard.ts`); the apps answer with
 * `POST /secrets/:id/answer`, which is also on the LAN allowlist, exact: it can only save or cancel the one open request
 * with that id, into the file the request already names. Its body holds the value, so nothing here logs a body, and no
 * reply carries the value.
 */

type FleetLike = Pick<Fleet, 'orchestratorOf' | 'workspaceOf' | 'refreshNow' | 'state'>;

function fail(res: Response, err: unknown) {
  const status = err instanceof SecretError || err instanceof ScopeError ? err.status : 500;
  res.status(status).json({ error: (err as Error).message });
}

export function secretRouter(fleet: FleetLike, requests: SecretRequests) {
  const r = express.Router();
  requests.onChange = () => fleet.refreshNow();

  /** `{name, why, target?}` → `{id, name, path, replaces, expiresAt, pollMs}`; 400 a bad name/target, 403 a target outside the roots. */
  r.post('/mcp/secret', async (req: Request, res: Response) => {
    try {
      const pane = req.headers['x-shephrd-pane'];
      const c = resolveCaller(fleet as Fleet, typeof pane === 'string' ? pane : undefined);
      const body = (req.body ?? {}) as Record<string, unknown>;
      const s = await requests.open(
        { workspace: c.workspace, orchestrator: c.orchestrator, paneId: c.paneId, level: c.level },
        { name: body.name, why: body.why, target: body.target },
        allowedRoots(fleet.state.workspaces),
      );
      res.json({ id: s.id, name: s.name, path: s.target, replaces: s.replaces, expiresAt: s.expiresAt, pollMs: POLL_MS });
    } catch (err) {
      fail(res, err);
    }
  });

  /** The tool waits: `{pending}` after a while, `{result}` once the user saved or cancelled (never the value). */
  r.post('/mcp/secret/:id/poll', async (req, res) => {
    const out = await requests.wait(req.params.id);
    if (out === 'pending') return void res.json({ pending: true });
    res.json({ result: toolResult(out) });
  });

  r.post('/mcp/secret/:id/close', (req, res) => {
    requests.close(req.params.id);
    res.json({ ok: true });
  });

  /** `SecretAnswer` → `SecretAnswerResult`; 409 when it is no longer open, 400 a bad value, 403 an unsafe target. */
  r.post('/secrets/:id/answer', async (req, res) => {
    try {
      const out = await requests.answer(req.params.id, (req.body ?? {}) as Record<string, unknown>);
      const body: SecretAnswerResult = 'saved' in out ? { ok: true, saved: true, name: out.name, path: out.path } : { ok: true, cancelled: true, name: out.name };
      res.json(body);
    } catch (err) {
      fail(res, err);
    }
  });

  return r;
}
