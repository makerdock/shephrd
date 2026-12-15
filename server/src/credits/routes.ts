import express from 'express';
import type { CreditRange } from '@shephrd/shared';
import { CreditsService } from './service.ts';
import { liveContext } from './context.ts';
import { PROVIDERS } from './registry.ts';
import { SqliteCreditStore } from './store.ts';

/** `GET /credits?range=24h|7d&refresh=1` (docs/API.md "Credits and quota"). Always 200: a failing provider is its own `error`. */
export function creditsRouter(service: CreditsService = new CreditsService(() => PROVIDERS, liveContext(), new SqliteCreditStore())) {
  const r = express.Router();
  r.get('/credits', async (req, res) => {
    const range: CreditRange = req.query.range === '7d' ? '7d' : '24h';
    res.json(await service.snapshot(range, req.query.refresh === '1'));
  });
  return r;
}
