import express from 'express';
import type { LanScope } from '@shephrd/shared';
import type { LanListener } from './listener.ts';

/**
 * Phone access management, mounted at `/api/lan` on the localhost listener only (behind `http/guard.ts`, so writes
 * need `X-Shephrd: 1` like every other write). None of these are in the LAN allowlist: a phone can't turn access on,
 * open a pairing or un-revoke itself.
 *
 * Since device scopes, the one exception: the LAN listener serves this router too, to full-scope devices only (a Mac
 * driving a remote server pairs phones and revokes devices through it). There the CSRF defence is the LAN app's own (any Origin refused, bearer token), and
 * `PUT /` is denied by `lan/app.ts` before it gets here: a remote caller must not switch off its own access.
 */
export function lanRouter(lan: LanListener) {
  const r = express.Router();
  r.use(express.json({ limit: '4kb' }));

  r.get('/', (_req, res) => {
    res.json(lan.status());
  });

  r.put('/', async (req, res) => {
    if (typeof req.body?.enabled !== 'boolean') return void res.status(400).json({ error: 'enabled (boolean) is required' });
    await lan.setEnabled(req.body.enabled);
    res.json(lan.status());
  });

  r.post('/pairing', (req, res) => {
    const scope: unknown = req.body?.scope ?? 'phone';
    if (scope !== 'phone' && scope !== 'full') return void res.status(400).json({ error: "scope must be 'phone' or 'full'" });
    try {
      lan.startPairing(scope as LanScope);
      res.json(lan.status());
    } catch (err) {
      res.status(409).json({ error: (err as Error).message });
    }
  });

  r.delete('/pairing', (_req, res) => {
    lan.pairing.cancel();
    res.json(lan.status());
  });

  r.post('/devices/:id/revoke', (req, res) => {
    if (!lan.revoke(req.params.id)) return void res.status(404).json({ error: 'no such device' });
    res.json(lan.status());
  });

  return r;
}
