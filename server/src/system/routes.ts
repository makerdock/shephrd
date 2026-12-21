import express from 'express';
import type { LoadActionResult, ThermalState } from '@shephrd/shared';
import type { LoadGuard } from './load-guard.ts';
import type { SlotActionResult } from '@shephrd/shared';
import type { LocalSlotQueue } from './slots.ts';

/**
 * Load guard routes (docs/API.md "Load guard"):
 * - `GET /system/load` → `SystemLoad`.
 * - `POST /system/load/pause-all`, `POST /system/load/resume-all` → `LoadActionResult`.
 * - `GET /system/slots` → `LocalSlots`; `PUT /system/slots/limit` `{limit|null}`; `POST /system/slots/cancel` and `/move-to-cloud` `{id, override?}` (a pinned-local item answers 409 unless `override: true`) → `SlotActionResult` (move-to-cloud answers `{accepted, id}` at once; the box is made in the background) (the hard local-agent limit, slots.ts).
 * - `POST /system/orphans/stop` `{pgid}` → `OrphanStopResult`: the orphan card's Stop, the user's click only (SIGTERM to
 *   that process group, after checking it is still the orphan the card showed). Mac only: not on the phone's allowlist.
 * - `POST /system/thermal` `{state}`: the Mac app relays `ProcessInfo.thermalState` (nominal|fair|serious|critical).
 * - `GET /attention/system` → the open `system` cards; `POST /attention/dismiss` with a `system:` id dismisses one
 *   (any other id falls through to the Workspace cards' route).
 */
export function systemRouter(guard: LoadGuard, slots: LocalSlotQueue, limit: { write(n: number | null): void }) {
  const r = express.Router();
  r.get('/system/load', (_req, res) => {
    res.json(guard.snapshot());
  });
  r.get('/system/slots', (_req, res) => {
    res.json(slots.snapshot());
  });
  r.put('/system/slots/limit', (req, res) => {
    const v = req.body?.limit;
    if (v !== null && !(Number.isInteger(v) && v >= 1 && v <= 64)) return void res.status(400).json({ error: 'limit must be a whole number from 1 to 64, or null for the default' });
    limit.write(v);
    void slots.kick();
    res.json(slots.snapshot());
  });
  r.post('/system/slots/cancel', (req, res) => {
    const ok = slots.cancel(String(req.body?.id ?? ''));
    res.status(ok ? 200 : 404).json({ ok, error: ok ? null : 'not queued (it may have started)', slots: slots.snapshot() } satisfies SlotActionResult);
  });
  r.post('/system/slots/move-to-cloud', (req, res) => {
    try {
      // Returns at once; the box is made in the background and the outcome comes back as a `[report]` (slots.ts).
      const { accepted, id } = slots.moveToCloud(String(req.body?.id ?? ''), { override: req.body?.override === true });
      res.json({ ok: true, error: null, accepted, id, slots: slots.snapshot() } satisfies SlotActionResult);
    } catch (err) {
      res.status(409).json({ ok: false, error: (err as Error).message, slots: slots.snapshot() } satisfies SlotActionResult);
    }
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
    // Not one of the guard's own cards (e.g. `system:nomac-low`, built by the attention feed): the Workspace agent router has it.
    if (!guard.dismiss(id)) return next();
    res.json({ ok: true });
  });
  return r;
}
