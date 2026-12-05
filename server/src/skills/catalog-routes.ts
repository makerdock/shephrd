import express, { type Response } from 'express';
import type { Catalog } from './catalog.ts';
import { UpdateError, type Updates } from './updates.ts';

/**
 * T4's skills routes (docs/API.md "Skills"), mounted by the aggregator `skills/routes.ts` on `/api`, never under `/api/mcp`:
 *
 * - `GET /skills/catalog?q&limit` and `GET /skills/catalog/:owner/:repo/:skillId`: the skills.sh adapter (catalog.ts).
 * - `POST /skills/:id/update/check`: look upstream, record `update`, apply nothing.
 *
 * Mount this router before T2's lifecycle routes so `/skills/catalog` is not read as an `:id`. The check is a write: the
 * aggregator (`skills/routes.ts`) puts the `X-Shephrd` guard in front of it. Not on the phone allowlist (lan/app.ts).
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

  return r;
}
