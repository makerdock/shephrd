import fs from 'node:fs';
import express, { type Request, type Response } from 'express';
import { CANVAS_FIGMA_LIMITS } from '@shephrd/shared';
import { ScopeError, resolveCaller } from '../hierarchy/scope.ts';
import type { Fleet } from '../fleet.ts';
import { exportSheet } from './resolve.ts';
import { CanvasError, LIMITS, assetFile, createCanvas, deleteCanvas, getCanvas, listCanvases, listVersions, putAsset, restoreCanvas, saveCanvas } from './store.ts';

/**
 * Design canvases over HTTP (docs/API.md "Canvases"), all under `/workspaces/:id/canvases`. A canvas belongs to one
 * Workspace: every store call takes the Workspace id from the URL, so another Workspace's canvas id is a 404. A request that
 * carries `X-Shephrd-Pane` (an agent) must come from a pane of that same Workspace, else 403. Stale writes are a 409 with
 * `{error, currentVersion}`.
 */

/** A scene is JSON up to the scene cap, plus the request's own fields. */
export const CANVAS_JSON_LIMIT = Math.max(LIMITS.sceneBytes, CANVAS_FIGMA_LIMITS.sceneBytes) + 4096;

export const CANVAS_ASSET_HEADERS: Record<string, string> = {
  'Content-Security-Policy': "default-src 'none'; sandbox",
  'X-Content-Type-Options': 'nosniff',
  'Referrer-Policy': 'no-referrer',
  'Cross-Origin-Resource-Policy': 'same-origin',
  // The hash names the content, so a cached copy is never stale.
  'Cache-Control': 'private, max-age=31536000, immutable',
};

function fail(res: Response, err: unknown) {
  if (err instanceof CanvasError) {
    return void res.status(err.status).json(err.status === 409 ? { error: err.message, currentVersion: err.currentVersion } : { error: err.message });
  }
  if (err instanceof ScopeError) return void res.status(err.status).json({ error: err.message });
  res.status(500).json({ error: (err as Error).message });
}

export function canvasRouter(fleet: Fleet) {
  const r = express.Router();
  const base = '/workspaces/:id/canvases';

  /** The Workspace id, after checking it exists and that an agent caller (if any) belongs to it. Returns who is writing. */
  const scope = (req: Request): { workspaceId: string; author: string } => {
    const workspaceId = String(req.params.id);
    if (!fleet.state.workspaces.some((w) => w.id === workspaceId)) throw new ScopeError(404, 'Workspace not found');
    const pane = req.headers['x-shephrd-pane'];
    if (pane === undefined) return { workspaceId, author: 'user' };
    const c = resolveCaller(fleet, typeof pane === 'string' ? pane : undefined);
    if (c.workspace.id !== workspaceId) throw new ScopeError(403, 'that canvas belongs to another Workspace');
    return { workspaceId, author: c.level === 'workspace' ? 'Workspace agent' : c.orchestrator.name };
  };
  const guarded = (fn: (req: Request, res: Response, who: { workspaceId: string; author: string }) => void | Promise<void>) => async (req: Request, res: Response) => {
    try {
      await fn(req, res, scope(req));
    } catch (err) {
      fail(res, err);
    }
  };
  const notFound = (res: Response) => void res.status(404).json({ error: 'no such canvas in this Workspace' });
  const big = express.json({ limit: CANVAS_JSON_LIMIT });

  r.get(base, guarded((_req, res, { workspaceId }) => void res.json(listCanvases(workspaceId))));

  r.post(base, big, guarded((req, res, { workspaceId, author }) => void res.status(201).json(createCanvas(workspaceId, req.body ?? {}, author))));

  r.get(`${base}/:cid`, guarded((req, res, { workspaceId }) => {
    const v = req.query.version === undefined ? undefined : Number(req.query.version);
    if (v !== undefined && !Number.isInteger(v)) throw new CanvasError(400, 'version is a whole number');
    const c = getCanvas(workspaceId, String(req.params.cid), v);
    if (!c) return notFound(res);
    res.json(c);
  }));

  r.get(`${base}/:cid/export`, guarded((req, res, { workspaceId }) => {
    if (req.query.format !== 'html') throw new CanvasError(400, 'format must be html');
    const v = req.query.version === undefined ? undefined : Number(req.query.version);
    if (v !== undefined && !Number.isInteger(v)) throw new CanvasError(400, 'version is a whole number');
    const c = getCanvas(workspaceId, String(req.params.cid), v);
    if (!c) return notFound(res);
    res.json(exportSheet(workspaceId, c));
  }));

  r.put(`${base}/:cid`, big, guarded((req, res, { workspaceId, author }) => void res.json(saveCanvas(workspaceId, String(req.params.cid), req.body ?? {}, author))));

  r.delete(`${base}/:cid`, guarded((req, res, { workspaceId }) => {
    if (!deleteCanvas(workspaceId, String(req.params.cid))) return notFound(res);
    res.status(204).end();
  }));

  r.get(`${base}/:cid/versions`, guarded((req, res, { workspaceId }) => {
    const v = listVersions(workspaceId, String(req.params.cid));
    if (!v) return notFound(res);
    res.json(v);
  }));

  r.post(`${base}/:cid/restore`, express.json({ limit: '8kb' }), guarded((req, res, { workspaceId, author }) => void res.json(restoreCanvas(workspaceId, String(req.params.cid), req.body ?? {}, author))));

  // The body is the image itself (any `image/*` content type; the store sniffs the real one).
  r.put(
    `${base}/:cid/assets/:hash`,
    express.raw({ type: () => true, limit: LIMITS.assetBytes }),
    guarded((req, res, { workspaceId }) => {
      res.json(putAsset(workspaceId, String(req.params.cid), String(req.params.hash), Buffer.isBuffer(req.body) ? req.body : Buffer.alloc(0)));
    }),
  );

  r.get(`${base}/:cid/assets/:hash`, guarded((req, res, { workspaceId }) => {
    const a = assetFile(workspaceId, String(req.params.cid), String(req.params.hash));
    if (!a) return void res.status(404).set(CANVAS_ASSET_HEADERS).type('text/plain').send('Not found');
    res.status(200).set(CANVAS_ASSET_HEADERS).set('Content-Type', a.type).send(fs.readFileSync(a.file));
  }));

  // A body over its limit (body-parser's `entity.too.large`) is a JSON 413, like the store's own caps.
  r.use(base, (err: { type?: string; status?: number }, _req: Request, res: Response, next: express.NextFunction) => {
    if (err?.type === 'entity.too.large') return void res.status(413).json({ error: 'the request body is over the canvas size limit' });
    next(err);
  });

  return r;
}
