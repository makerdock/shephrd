import express, { type Request, type Response } from 'express';
import type { FigmaStatus } from '@shephrd/shared';
import { CanvasError } from '../canvases/store.ts';
import type { Fleet } from '../fleet.ts';
import { ScopeError, resolveCaller } from '../hierarchy/scope.ts';
import { keyLookup } from '../secrets/registry.ts';
import { FigmaError, createFigmaClient, observedState } from './client.ts';
import { importPage, linkFile } from './import.ts';
import { updateFile } from './update.ts';
import { FigmaLinkError, parseFigmaLink } from './link.ts';
import { getFigmaFile, listFigmaFiles, touchFigmaFile } from './store.ts';

/**
 * Figma over HTTP (docs/API.md "Figma"). `GET /figma/status` never calls Figma unless `?check=1`; `POST /figma/parse-link`
 * is pure. Localhost only (not on the LAN allowlist): the token's owner is the Mac's user.
 */

export function figmaStatus(): FigmaStatus {
  const key = keyLookup('figma');
  const o = observedState();
  const configured = !!key;
  return {
    configured,
    hint: key && key.value.length > 8 ? key.value.slice(-4) : null,
    state: configured ? o.state : 'unconfigured',
    user: configured ? o.user : null,
    rate: o.rate,
    lastError: o.lastError,
    checkedAt: o.checkedAt,
  };
}

const KEY = /^[A-Za-z0-9]{10,64}$/;
const PAGE = /^\d{1,12}:\d{1,12}$/;

function fail(res: Response, err: unknown) {
  if (err instanceof FigmaError) {
    if (err.retryAfterSec) res.set('Retry-After', String(err.retryAfterSec));
    return void res.status(err.status).json({ error: err.message, code: err.code, ...(err.retryAfterSec ? { retryAfterSec: err.retryAfterSec } : {}) });
  }
  if (err instanceof CanvasError || err instanceof ScopeError || err instanceof FigmaLinkError) return void res.status(err instanceof FigmaLinkError ? 400 : err.status).json({ error: err.message });
  res.status(500).json({ error: (err as Error).message });
}

/** `/figma/*` (status, link parsing) and `/workspaces/:id/figma/*` (linked files and page import). Localhost only; import writes need the Mac or an agent of that Workspace. */
export function figmaRouter(fleet: Fleet, client = createFigmaClient()) {
  const r = express.Router();
  const scope = (req: Request): { workspaceId: string; author: string } => {
    const workspaceId = String(req.params.id);
    if (!fleet.state.workspaces.some((w) => w.id === workspaceId)) throw new ScopeError(404, 'Workspace not found');
    const pane = req.headers['x-shephrd-pane'];
    if (pane === undefined) return { workspaceId, author: 'user' };
    const c = resolveCaller(fleet, typeof pane === 'string' ? pane : undefined);
    if (c.workspace.id !== workspaceId) throw new ScopeError(403, 'that file belongs to another Workspace');
    return { workspaceId, author: c.level === 'workspace' ? 'Workspace agent' : c.orchestrator.name };
  };
  const guarded = (fn: (req: Request, res: Response, who: { workspaceId: string; author: string }) => unknown) => async (req: Request, res: Response) => {
    try {
      await fn(req, res, scope(req));
    } catch (err) {
      fail(res, err);
    }
  };
  const keyOf = (req: Request): string => {
    const k = String(req.params.key);
    if (!KEY.test(k)) throw new FigmaLinkError('bad file key');
    return k;
  };
  const deps = { client };
  const base = '/workspaces/:id/figma/files';

  r.get(base, guarded((_req, res, { workspaceId }) => void res.json(listFigmaFiles(workspaceId))));
  r.post(base, express.json({ limit: '8kb' }), guarded(async (req, res, { workspaceId }) => {
    const link = parseFigmaLink((req.body as { url?: unknown } | undefined)?.url);
    res.status(201).json(await linkFile(deps, workspaceId, link.fileKey));
  }));
  r.get(`${base}/:key`, guarded((req, res, { workspaceId }) => {
    const f = touchFigmaFile(workspaceId, keyOf(req));
    if (!f) return void res.status(404).json({ error: 'no such Figma file in this Workspace' });
    res.json(f);
  }));
  r.post(`${base}/:key/update`, guarded(async (req, res, { workspaceId, author }) => {
    const out = await updateFile(deps, workspaceId, keyOf(req), author);
    if (out.retryAfterSec) res.set('Retry-After', String(out.retryAfterSec));
    res.json(out);
  }));
  r.post(`${base}/:key/pages/:pageId/import`, guarded(async (req, res, { workspaceId, author }) => {
    const pageId = String(req.params.pageId);
    if (!PAGE.test(pageId)) throw new FigmaLinkError('bad page id');
    const key = keyOf(req);
    if (!getFigmaFile(workspaceId, key)) return void res.status(404).json({ error: 'no such Figma file in this Workspace' });
    res.json(await importPage(deps, workspaceId, key, pageId, author));
  }));

  r.get('/figma/status', async (req, res) => {
    if (req.query.check === '1' && keyLookup('figma')) {
      try {
        await client.me();
      } catch (e) {
        if (!(e instanceof FigmaError)) throw e; // the failure is in the status itself
      }
    }
    res.json(figmaStatus());
  });

  r.post('/figma/parse-link', express.json({ limit: '8kb' }), (req, res) => {
    try {
      res.json(parseFigmaLink((req.body as { url?: unknown } | undefined)?.url));
    } catch (e) {
      if (e instanceof FigmaLinkError) return void res.status(400).json({ error: e.message });
      throw e;
    }
  });

  return r;
}
