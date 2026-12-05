import express, { type NextFunction, type Request, type Response } from 'express';
import type { SkillCopier } from './copy.ts';

/**
 * T6's routes, mounted by `skills/routes.ts` on `/api` (never `/api/mcp`, not on the LAN allowlist): `POST /skills/copy`
 * and the Workspace source of `POST /skills/import` (any other source falls through to T2's handler). Both need the
 * `X-Shephrd` header, and neither is open to a device, `full` scope included (D3).
 */

export interface CopyRoutesDeps {
  copier: SkillCopier;
  /** `write(false)` of the aggregator: X-Shephrd on localhost, no device. */
  guard: (req: Request, res: Response, next: NextFunction) => void;
  callerOf: (res: Response) => string;
  fail: (res: Response, err: unknown) => void;
}

export function copyRouter({ copier, guard, callerOf, fail }: CopyRoutesDeps) {
  const r = express.Router();
  const json = express.json({ limit: '16kb' });
  const run = (fn: (req: Request, res: Response) => Promise<unknown>) => async (req: Request, res: Response) => {
    try {
      res.json(await fn(req, res));
    } catch (err) {
      fail(res, err);
    }
  };
  r.post('/skills/copy', guard, json, run((req, res) => copier.copy(req.body, callerOf(res))));
  // Registered before T2's import route: a Workspace source is handled here, anything else goes on to the registry.
  r.post('/skills/import', guard, json, (req, res, next) => {
    const src = req.body?.source;
    if (!src || typeof src !== 'object' || !('workspaceId' in src)) return next();
    void run((q, s) => copier.importWorkspace(q.body, callerOf(s)))(req, res);
  });
  return r;
}
