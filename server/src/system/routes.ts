import express from 'express';
import type { LoadActionResult, ThermalState } from '@shephrd/shared';
import type { LoadGuard } from './load-guard.ts';

/**
 * Load guard routes (docs/API.md "Load guard"):
 * - `GET /system/load` → `SystemLoad`.
 * - `POST /system/load/pause-all`, `POST /system/load/resume-all` → `LoadActionResult`.
 * - `POST /system/orphans/stop` `{pgid}` → `OrphanStopResult`: the orphan card's Stop, the user's click only (SIGTERM to
 *   that process group, after checking it is still the orphan the card showed). Mac only: not on the phone's allowlist.
 * - `POST /system/thermal` `{state}`: the Mac app relays `ProcessInfo.thermalState` (nominal|fair|serious|critical).
 * - `GET /attention/system` → the open `system` cards; `POST /attention/dismiss` with a `system:` id dismisses one
 *   (any other id falls through to the Workspace cards' route).
 */
export function systemRouter(guard: LoadGuard) {
  const r = express.Router();
  r.get('/system/load', (_req, res) => {
    res.json(guard.snapshot());
  });
  r.post('/system/load/pause-all', async (_req, res) => {
    const sent = await guard.pauseAll();
    res.json({ sent, load: guard.snapshot() } satisfies LoadActionResult);
  });
  r.post('/system/load/resume-all', async (_req, res) => {
    const sent = await guard.resumeAllManual();
    res.json({ sent, load: guard.snapshot() } satisfies LoadActionResult);
  });
  r.post('/system/orphans/stop', async (req, res) => {
    const pgid = Number(req.body?.pgid);
    if (!Number.isInteger(pgid) || pgid <= 1) return void res.status(400).json({ error: 'pgid must be a process group id' });
    const r = await guard.stopOrphan(pgid);
    res.status(r.ok ? 200 : 409).json(r);
  });
  r.post('/system/thermal', (req, res) => {
    const state = req.body?.state as ThermalState;
    if (!['nominal', 'fair', 'serious', 'critical'].includes(state)) return void res.status(400).json({ error: 'state must be nominal, fair, serious or critical' });
    guard.setAppThermal(state);
    res.json({ ok: true });
  });
  r.get('/attention/system', (_req, res) => {
    res.json(guard.cards());
  });
  r.post('/attention/dismiss', (req, res, next) => {
    const id = String(req.body?.id ?? '');
    if (!id.startsWith('system:')) return next();
    if (!guard.dismiss(id)) return void res.status(404).json({ error: 'no such item' });
    res.json({ ok: true });
  });
  return r;
}
