import express, { type Response } from 'express';
import type { KeysStatus, LanDevice } from '@shephrd/shared';
import { InstaboxError, instabox } from '../cloud/service.ts';
import { redact } from '../redact.ts';
import { SecretError } from './envfile.ts';
import { type InstaboxKeys, listKeys, phoneView, removeKey, revokeKey, setKey } from './registry.ts';

/**
 * Settings → Keys & secrets (docs/API.md "Keys & secrets"), over the secrets registry (`registry.ts`):
 *
 *   GET    /keys              every key, metadata only (set, where, when, `…abcd`), and the paired devices
 *   GET    /keys/phone        the same without hints: the only one on the LAN allowlist (read-only for the phone)
 *   PUT    /keys/:id          {value} → set or replace; the value is written (mode 600) and never sent back
 *   DELETE /keys/:id          remove it here (its line, settings field or CLI sign-in file)
 *   POST   /keys/:id/revoke   {confirm: true} → revoke it at the provider (Instabox logout, an Instabox Secret)
 *
 * Paired devices are revoked through the existing `POST /api/lan/devices/:id/revoke` (lan/routes.ts): one revoke path.
 * Writes go through `http/guard.ts` like every write; a phone token never reaches them (not allowlisted).
 */

export interface KeysDeps {
  devices: () => LanDevice[];
  instabox: InstaboxKeys | null;
}

/** The registry's Instabox port over the `instabox` service: no CLI here means nothing is offered. */
export const instaboxKeys: InstaboxKeys = {
  secretNames: () => instabox.secretNamesList(),
  setSecret: async (which, value) => {
    if (which !== 'claude') throw new SecretError(405, 'Set the GitHub token in Settings → Instabox.');
    await instabox.setClaude(value);
  },
  removeSecret: (name) => instabox.removeSecret(name),
  logout: () => instabox.logout(),
};

function fail(res: Response, err: unknown) {
  const status = err instanceof SecretError || err instanceof InstaboxError ? err.status : 500;
  // Messages name keys and files, never a value; redacted all the same.
  res.status(status).json({ error: redact((err as Error).message || 'failed') });
}

export function keysRouter(deps: KeysDeps) {
  const r = express.Router();
  const status = async (phone = false): Promise<KeysStatus> => {
    const keys = await listKeys({ instabox: deps.instabox });
    return { keys: phone ? phoneView(keys) : keys, devices: deps.devices() };
  };
  const json = express.json({ limit: '32kb' });

  r.get('/keys', async (_req, res) => {
    try {
      res.json(await status());
    } catch (err) {
      fail(res, err);
    }
  });

  r.get('/keys/phone', async (_req, res) => {
    try {
      res.json(await status(true));
    } catch (err) {
      fail(res, err);
    }
  });

  r.put('/keys/:id', json, async (req, res) => {
    try {
      await setKey(req.params.id, (req.body as { value?: unknown } | undefined)?.value, { instabox: deps.instabox });
      res.json(await status());
    } catch (err) {
      fail(res, err);
    }
  });

  r.delete('/keys/:id', async (req, res) => {
    try {
      await removeKey(req.params.id);
      res.json(await status());
    } catch (err) {
      fail(res, err);
    }
  });

  r.post('/keys/:id/revoke', json, async (req, res) => {
    if ((req.body as { confirm?: unknown } | undefined)?.confirm !== true) return void res.status(400).json({ error: 'confirm: true is required' });
    try {
      await revokeKey(req.params.id, { instabox: deps.instabox });
      res.json(await status());
    } catch (err) {
      fail(res, err);
    }
  });

  return r;
}
