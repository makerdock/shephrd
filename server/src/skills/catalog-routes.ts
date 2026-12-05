import express, { type NextFunction, type Request, type Response } from 'express';
import type { Catalog } from './catalog.ts';
import { UpdateError, type Updates } from './updates.ts';

/**
 * T4's skills routes (docs/API.md "Skills"), mounted by the aggregator `skills/routes.ts` on `/api`, never under `/api/mcp`:
 *
 * - `GET /skills/catalog?q&limit` and `GET /skills/catalog/:owner/:repo/:skillId`: the skills.sh adapter (catalog.ts).
 * - `POST /skills/:id/update/check`: look upstream, record `update`, apply nothing.
 * - `GET /skills/:id/review?to=<sha>`: with `to`, T2's review plus `diffFrom`; without it, `next()` so T2's handler answers.
 * - `POST /skills/:id/update {toRef, reviewedHash}`: stage a reviewed update as pending-review.
 *
 * Mount this router before T2's lifecycle router so `/skills/catalog` is not read as an `:id`. Writes are
 * localhost-only (http/guard.ts); the phone allowlist (lan/app.ts) does not list any of these.
 */
export function catalogRouter(catalog: Catalog, updates: Updates) {
  const r = express.Router();

  r.get('/skills/catalog', async (req, res) => {
    const q = typeof req.query.q === 'string' ? req.query.q : '';
    const limit = typeof req.query.limit === 'string' ? Number(req.query.limit) : undefined;
    res.json(await catalog.search(q, limit));
  });

  r.get('/skills/catalog/:owner/:repo/:skillId', async (req, res) => {
    const out = await catalog.detail(String(req.params.owner), String(req.params.repo), String(req.params.skillId));
    if (out.detail) res.json(out.detail);
    else res.status(out.error === 'not-found' ? 404 : 502).json({ error: out.error ?? 'unreachable' });
  });

  const fail = (res: Response, e: unknown) => {
    const status = e instanceof UpdateError ? e.status : 500;
    res.status(status).json({ error: e instanceof UpdateError ? e.message : 'failed' });
  };

  r.post('/skills/:id/update/check', async (req, res) => {
    try {
      res.json(await updates.check(String(req.params.id)));
    } catch (e) {
      fail(res, e);
    }
  });

  r.get('/skills/:id/review', async (req: Request, res: Response, next: NextFunction) => {
    if (typeof req.query.to !== 'string') return next();
    try {
      res.json(await updates.reviewWithDiff(String(req.params.id), req.query.to));
    } catch (e) {
      fail(res, e);
    }
  });

  r.post('/skills/:id/update', async (req, res) => {
    try {
      res.json(await updates.applyUpdate(String(req.params.id), req.body));
    } catch (e) {
      fail(res, e);
    }
  });

  return r;
}
