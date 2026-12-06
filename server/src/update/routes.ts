import express, { type Response } from 'express';
import { redact } from '../redact.ts';
import { ReleaseError, type Releases, releases } from './releases.ts';
import { type Updates, UpdateError, updates } from './service.ts';

/**
 * Update routes (docs/API.md "Updates"). Localhost and full-scope devices only: not on the phone's allowlist. Nothing in a
 * request chooses what is installed: it is always this checkout's `origin/main`.
 */

export function updateRouter(svc: Updates = updates) {
  const r = express.Router();
  const answer = async (res: Response, fn: () => Promise<unknown>) => {
    try {
      res.json(await fn());
    } catch (err) {
      res.status(err instanceof UpdateError ? err.status : 500).json({ error: redact((err as Error).message) });
    }
  };
  r.get('/update', (req, res) => void answer(res, () => svc.status()));
  r.post('/update/check', (req, res) => void answer(res, () => svc.check()));
  r.post('/update/server', (req, res) => void answer(res, () => svc.applyServer()));
  return r;
}

/**
 * App release routes (docs/API.md "App releases"): metadata and download addresses only, never the GitHub token. Localhost
 * and full-scope devices, like `/update`: not on the phone's allowlist.
 */
export function releaseRouter(svc: Releases = releases) {
  const r = express.Router();
  const answer = async (res: Response, fn: () => Promise<unknown>) => {
    try {
      res.json(await fn());
    } catch (err) {
      res.status(err instanceof ReleaseError ? err.status : 500).json({ error: redact((err as Error).message) });
    }
  };
  r.get('/releases/latest', (_req, res) => void answer(res, () => svc.latest()));
  r.get('/releases/assets/:id/url', (req, res) => void answer(res, () => svc.download(String(req.params.id))));
  return r;
}
