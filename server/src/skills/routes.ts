import express, { type NextFunction, type Request, type Response } from 'express';
import type { LanDevice, ServerEvent } from '@shephrd/shared';
import { SkillError, SkillsService } from './service.ts';
import type { CapabilitiesFleet } from '../capabilities/routes.ts';
import { catalogRouter } from './catalog-routes.ts';
import { createCatalog, type Catalog } from './catalog.ts';
import { copyRouter } from './copy-routes.ts';
import { SkillCopier, type CopyDeps } from './copy.ts';
import { createUpdates, type UpdateRegistry, type Updates } from './updates.ts';

/**
 * Skills routes (docs/API.md "Skills"), mounted on the API router at `/api` and NEVER under `/api/mcp`: no agent can
 * import, enable or update a skill. This is the aggregator: T4 and T6 each add one line below (T3's routes are mounted by http/routes.ts).
 *
 * Who may call what (D3): the Mac on localhost (it carries `X-Shephrd: 1`) may do everything; a `full`-scope remote
 * device may only read, disable and remove; a `phone` device never reaches these routes (not on the LAN allowlist).
 * The handler checks `res.locals.device` itself, so a change to the allowlist cannot open an import to a device.
 */

/** T4's port onto T2's registry: the service reads and writes `skills.json`; the checker only ever sets `update`. */
export function registryOf(service: SkillsService): UpdateRegistry {
  return {
    list: () => service.listInstalled(),
    get: (id) => service.getInstalled(id),
    setUpdate: (id, update) => service.setUpdate(id, update),
  };
}

export interface SkillsRouterOptions {
  service?: SkillsService;
  catalog?: Catalog;
  updates?: Updates;
  emit?: (ev: ServerEvent) => void;
  /** Stand-ins for `gh` and the target's GitHub origin (T6 tests). */
  copy?: Pick<CopyDeps, 'gh' | 'repoOf'>;
}

/** Who is writing: a LAN device (lan/app.ts sets `res.locals.device`), else the user at the Mac. */
const device = (res: Response): LanDevice | undefined => res.locals.device as LanDevice | undefined;
export const callerOf = (res: Response): string => {
  const d = device(res);
  return d ? `device:${d.id}` : 'user';
};

/** Writes need the `X-Shephrd` header (localhost); from a device, only `allowFull` ones. */
function write(allowFull: boolean) {
  return (req: Request, res: Response, next: NextFunction) => {
    const d = device(res);
    if (d) {
      if (!allowFull || d.scope !== 'full') return void res.status(403).json({ error: 'only the Mac can do this' });
    } else if (req.headers['x-shephrd'] !== '1') {
      return void res.status(403).json({ error: 'missing X-Shephrd header' });
    }
    next();
  };
}

function fail(res: Response, err: unknown) {
  if (err instanceof SkillError) return void res.status(err.status).json({ error: err.message });
  console.error('[shephrd] skills:', (err as Error).message);
  res.status(500).json({ error: 'skills: internal error' });
}

export function skillsRouter(fleet: CapabilitiesFleet, opts: SkillsRouterOptions = {}) {
  const r = express.Router();
  const service = opts.service ?? new SkillsService({ emit: opts.emit });
  const json = express.json({ limit: '16kb' });
  const handle = (fn: (req: Request, res: Response) => Promise<unknown> | unknown) => async (req: Request, res: Response) => {
    try {
      res.json(await fn(req, res));
    } catch (err) {
      fail(res, err);
    }
  };

  service.sync();

  // T6: copy into another Workspace, and the Workspace source of import (it must come before T2's import route).
  r.use(copyRouter({ copier: new SkillCopier({ service, fleet, ...opts.copy }), guard: write(false), callerOf, fail }));

  r.get('/skills', handle(() => service.overview()));
  r.post('/skills/import', write(false), json, handle((req, res) => service.import(req.body, callerOf(res))));
  r.get('/skills/:id/review', handle((req) => service.review(String(req.params.id), typeof req.query.toRef === 'string' ? req.query.toRef : undefined)));
  r.post('/skills/:id/enable', write(false), json, handle((req, res) => service.enable(String(req.params.id), req.body?.reviewedHash, req.body?.cloud, callerOf(res))));
  r.post('/skills/:id/disable', write(true), handle((req, res) => service.disable(String(req.params.id), callerOf(res))));
  r.post('/skills/:id/update', write(false), json, handle((req, res) => service.update(String(req.params.id), req.body?.toRef, req.body?.reviewedHash, callerOf(res))));
  r.delete('/skills/:id', write(true), handle((req, res) => service.remove(String(req.params.id), callerOf(res))));

  // T3 (workspace skills) is mounted by http/routes.ts; T4 and T6 add their line here. The update check is a write, so
  // it gets the X-Shephrd guard first. None of the `:id` routes above match `GET /skills/catalog`.
  r.post('/skills/:id/update/check', write(false));
  r.use(catalogRouter(opts.catalog ?? createCatalog(), opts.updates ?? createUpdates({ registry: registryOf(service) })));

  return r;
}
