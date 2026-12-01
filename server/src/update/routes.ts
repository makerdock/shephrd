import express, { type Request, type Response } from 'express';
import { redact } from '../redact.ts';
import { type Updates, UpdateError, updates } from './service.ts';

/**
 * Update routes (docs/API.md "Updates"). Localhost and full-scope devices only: not on the phone's allowlist. Nothing in a
 * request chooses what is installed: it is always this checkout's `origin/main`.
 */

const LOOPBACK = /^(::1|127\.|::ffff:127\.)/;

export function updateRouter(svc: Updates = updates) {
  const r = express.Router();
  const answer = async (res: Response, fn: () => Promise<unknown>) => {
    try {
      res.json(await fn());
    } catch (err) {
      res.status(err instanceof UpdateError ? err.status : 500).json({ error: redact((err as Error).message) });
    }
  };
  const app = (req: Request) => req.query.app;
  r.get('/update', (req, res) => void answer(res, () => svc.status(app(req))));
  r.post('/update/check', (req, res) => void answer(res, () => svc.check(app(req))));
  r.post('/update/server', (req, res) => void answer(res, () => svc.applyServer(app(req))));
  // The build is for the app on this machine; another one couldn't use it.
  r.post('/update/app', (req, res) =>
    void answer(res, () => {
      if (!LOOPBACK.test(req.socket.remoteAddress ?? '')) throw new UpdateError(403, 'The app is updated through the server on its own Mac.');
      return svc.applyApp(app(req));
    }),
  );
  return r;
}
