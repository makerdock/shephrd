import express, { type Response } from 'express';
import type { InstaboxSettingsRequest } from '@shephrd/shared';
import type { Fleet } from '../fleet.ts';
import { originRepo } from './repo.ts';
import { redact } from './secrets.ts';
import { type Instabox, InstaboxError, instabox } from './service.ts';

/**
 * Instabox routes (docs/API.md "Instabox"). Localhost and full-scope devices only: not on the phone's allowlist. Tokens
 * come in and go straight to Instabox; nothing here returns or logs one.
 */

function fail(res: Response, err: unknown) {
  res.status(err instanceof InstaboxError ? err.status : 500).json({ error: redact((err as Error).message) });
}

export function instaboxRouter(fleet: Pick<Fleet, 'state'>, svc: Instabox = instabox) {
  const r = express.Router();
  const answer = (fn: () => Promise<unknown>) => async (res: Response) => {
    try {
      res.json(await fn());
    } catch (err) {
      fail(res, err);
    }
  };
  const token = (body: unknown) => {
    const t = (body as { token?: unknown } | undefined)?.token;
    if (typeof t !== 'string' || !t.trim()) throw new InstaboxError(400, 'token is required');
    return t;
  };
  /** The open Workspaces' GitHub repos: what a saved PAT should reach. */
  const repos = async () => (await Promise.all(fleet.state.workspaces.map((w) => originRepo(w.root ?? '')))).filter((x): x is string => !!x);

  r.get('/instabox', (_req, res) => void answer(() => svc.status())(res));
  r.post('/instabox/login', (_req, res) => void answer(() => svc.login())(res));
  r.delete('/instabox/login', (_req, res) =>
    void answer(() => {
      svc.cancelLogin();
      return svc.status();
    })(res),
  );
  r.put('/instabox/github', (req, res) => void answer(async () => svc.setGithub(token(req.body), await repos()))(res));
  r.post('/instabox/github/cli', (_req, res) => void answer(async () => svc.setGithubFromCli(await repos()))(res));
  r.put('/instabox/claude', (req, res) => void answer(async () => svc.setClaude(token(req.body)))(res));
  r.put('/instabox/settings', (req, res) => void answer(() => svc.setSettings((req.body ?? {}) as InstaboxSettingsRequest))(res));
  return r;
}
