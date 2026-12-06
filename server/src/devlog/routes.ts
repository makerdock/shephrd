import express from 'express';
import type { DevLogLevel } from '@shephrd/shared';
import { read } from './ring.ts';

/**
 * Dev mode's server log, read-only. `GET /api/dev/logs?since=&limit=&level=&q=&requestId=` → `DevLogPage`.
 *
 * Who may read it is decided before this router, not here: the localhost listener (the guard), and the LAN listener only
 * for a full-scope device. A phone-scoped device never reaches it (404, it is not on `LAN_ALLOWLIST`), and an unpaired
 * caller gets 401 before any routing. Lines were redacted when they were logged (ring.ts) and the JSON body is redacted
 * again on the way out (`redactJsonBodies`).
 */
export function devLogRouter() {
  const r = express.Router();
  const levels = new Set(['debug', 'info', 'warn', 'error']);
  const num = (v: unknown) => (typeof v === 'string' && /^\d+$/.test(v) ? Number(v) : undefined);
  const str = (v: unknown, max: number) => (typeof v === 'string' && v ? v.slice(0, max) : undefined);

  r.get('/dev/logs', (req, res) => {
    const level = typeof req.query.level === 'string' && levels.has(req.query.level) ? (req.query.level as DevLogLevel) : undefined;
    res.json(read({ since: num(req.query.since), limit: num(req.query.limit), level, q: str(req.query.q, 200), requestId: str(req.query.requestId, 64) }));
  });

  return r;
}
