import express, { type Response } from 'express';
import { redact } from '../redact.ts';
import { type Setup, SetupError, setup } from './service.ts';

/**
 * Server setup routes (docs/API.md "Server setup"). Localhost and full-scope devices only: not on the phone's allowlist.
 * A tool is named from a fixed list; nothing in a body reaches a command line.
 */
export function setupRouter(svc: Setup = setup) {
  const r = express.Router();
  const answer = async (res: Response, fn: () => Promise<unknown>) => {
    try {
      res.json(await fn());
    } catch (err) {
      res.status(err instanceof SetupError ? err.status : 500).json({ error: redact((err as Error).message) });
    }
  };
  r.get('/setup', (_req, res) => void answer(res, () => svc.status()));
  r.post('/setup/:tool/start', (req, res) => void answer(res, () => svc.start(req.params.tool)));
  r.delete('/setup/:tool/start', (req, res) => void answer(res, () => svc.cancel(req.params.tool)));
  r.post('/setup/:tool/code', (req, res) => void answer(res, () => svc.code(req.params.tool, (req.body as { code?: unknown } | undefined)?.code)));
  return r;
}
