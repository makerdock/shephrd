import express from 'express';
import type { ProdWatchState, ServerEvent } from '@shephrd/shared';
import { listAnomalies, listSources, parseSettingsPatch, readBudget, setSettings } from './store.ts';

/**
 * `PUT /prodwatch/settings` (docs/API.md "Prod watch"): the mode and caps, Mac only. Like `PUT /supervisor/settings` it sits
 * behind `http/guard.ts` (unchanged) and is NOT on the phone's allowlist (`lan/app.ts`), so a paired phone gets a 404.
 */

/** The store's view of Prod watch, for an event when the scanner's own state isn't to hand (it adds `lastTickAt`). */
export function storedState(lastTickAt: number | null = null): ProdWatchState {
  return { budget: readBudget(), sources: listSources(), anomalies: listAnomalies({ openOnly: true }), lastTickAt };
}

export function prodwatchSettingsRouter(opts: { emit: (ev: ServerEvent) => void; state?: () => ProdWatchState }) {
  const r = express.Router();
  r.put('/prodwatch/settings', (req, res) => {
    const patch = parseSettingsPatch(req.body);
    if (!patch) return void res.status(400).json({ error: 'expected {mode?: "off"|"detect-only"|"on", caps?: {researchPerDay?, cardsPerWorkspacePerDay?, sourceCallsPerDay?}} with whole numbers >= 0' });
    const settings = setSettings(patch);
    opts.emit({ type: 'prodwatch', state: (opts.state ?? storedState)() });
    res.json(settings);
  });
  return r;
}
