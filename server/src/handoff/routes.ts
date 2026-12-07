import express, { type Response } from 'express';
import type { Fleet } from '../fleet.ts';
import { ScopeError, resolveCaller, type Caller } from '../hierarchy/scope.ts';
import { type GhRunner } from '../github/gh.ts';
import { attachReleaseAsset } from './release.ts';
import { UPLOAD_CHUNK_BYTES, UploadError, appendChunk, completeUpload, findUpload, openUpload, statusOf, type Upload } from './store.ts';

/**
 * `upload_artifact` over HTTP (a local Session's tool; a cloud Session's box feeds the same store itself, `cloud/calls.ts`)
 * and `attach_release_asset`. Mounted by `http/mcp-routes.ts` under `/api/mcp`.
 *
 *   POST /uploads {name, size, sha256, purpose?}  → {id, received, size, chunkBytes}   (the same file again resumes)
 *   GET  /uploads/:id                              → {id, received, size, state}
 *   POST /uploads/:id/chunk?offset=N  (octet-stream, ≤ 5 MB) → {received}; 409 + `received` when offset is wrong
 *   POST /uploads/:id/complete                     → {id, path, sha256, size}; 422 on a sha256 mismatch (the upload is dropped)
 *   POST /release-assets {artifactId, repo, tag | releaseId, clobber?}
 */

const viewOf = (u: Upload) => ({ id: u.id, name: u.name, size: u.size, received: u.received, state: u.state, chunkBytes: UPLOAD_CHUNK_BYTES });

/** Who may touch an upload: the Session that made it, or the Workspace agent of its Workspace. */
export function mayTouch(c: Caller, u: Upload): boolean {
  return u.orchestratorId === c.orchestrator.id || (c.level === 'workspace' && u.workspaceId === c.workspace.id);
}

export function openFor(c: Caller, body: Record<string, unknown>): Upload {
  return openUpload({
    requestId: c.orchestrator.session?.requestId ?? 'adhoc',
    workspaceId: c.workspace.id,
    orchestratorId: c.orchestrator.id,
    paneId: c.paneId,
    name: body.name,
    size: body.size,
    sha256: body.sha256,
    purpose: body.purpose,
  });
}

export function handoffRouter(fleet: Fleet, deps: { gh?: GhRunner } = {}) {
  const r = express.Router();
  const caller = (req: express.Request) => {
    const pane = req.headers['x-shephrd-pane'];
    return resolveCaller(fleet, typeof pane === 'string' ? pane : undefined);
  };
  const fail = (res: Response, err: unknown) => {
    if (err instanceof ScopeError || err instanceof UploadError) {
      const received = (err as { received?: number }).received;
      return void res.status(err.status).json({ error: err.message, ...(received !== undefined ? { received } : {}) });
    }
    res.status(500).json({ error: (err as Error).message });
  };
  const owned = (c: Caller, id: string): Upload => {
    const u = statusOf(id);
    if (!u || !mayTouch(c, u)) throw new UploadError(404, `no upload ${id} of yours`);
    return u;
  };

  r.post('/uploads', (req, res) => {
    try {
      const u = openFor(caller(req), req.body ?? {});
      res.json(viewOf(u));
    } catch (err) {
      fail(res, err);
    }
  });

  r.get('/uploads/:id', (req, res) => {
    try {
      res.json(viewOf(owned(caller(req), req.params.id)));
    } catch (err) {
      fail(res, err);
    }
  });

  r.post('/uploads/:id/chunk', express.raw({ type: 'application/octet-stream', limit: '5mb' }), (req, res) => {
    try {
      const u = owned(caller(req), req.params.id);
      const offset = Number(req.query.offset);
      if (!Number.isInteger(offset) || offset < 0) throw new UploadError(400, 'offset: a whole number');
      if (!Buffer.isBuffer(req.body)) throw new UploadError(400, 'send the chunk as application/octet-stream');
      res.json({ received: appendChunk(u.id, offset, req.body).received });
    } catch (err) {
      fail(res, err);
    }
  });

  r.post('/uploads/:id/complete', (req, res) => {
    try {
      const u = owned(caller(req), req.params.id);
      res.json(completeUpload(u.id));
    } catch (err) {
      fail(res, err);
    }
  });

  /** The Workspace agent and a Session alike: the caller's own Workspace decides which repos are allowed. */
  r.post('/release-assets', async (req, res) => {
    try {
      const c = caller(req);
      const b = req.body ?? {};
      const u = typeof b.artifactId === 'string' ? findUpload(b.artifactId) : null;
      if (u && !mayTouch(c, u) && u.workspaceId !== c.workspace.id) throw new UploadError(404, `no uploaded file ${b.artifactId} in this Workspace`);
      res.json(await attachReleaseAsset({ workspaceId: c.workspace.id, workspaceRoot: c.workspace.root ?? null, artifactId: b.artifactId, repo: b.repo, tag: b.tag, releaseId: b.releaseId, clobber: b.clobber }, { gh: deps.gh }));
    } catch (err) {
      fail(res, err);
    }
  });

  return r;
}
