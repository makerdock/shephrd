import express from 'express';
import type { FigmaStatus } from '@shephrd/shared';
import { keyLookup } from '../secrets/registry.ts';
import { FigmaError, createFigmaClient, observedState } from './client.ts';
import { FigmaLinkError, parseFigmaLink } from './link.ts';

/**
 * Figma over HTTP (docs/API.md "Figma"). `GET /figma/status` never calls Figma unless `?check=1`; `POST /figma/parse-link`
 * is pure. Localhost only (not on the LAN allowlist): the token's owner is the Mac's user.
 */

export function figmaStatus(): FigmaStatus {
  const key = keyLookup('figma');
  const o = observedState();
  const configured = !!key;
  return {
    configured,
    hint: key && key.value.length > 8 ? key.value.slice(-4) : null,
    state: configured ? o.state : 'unconfigured',
    user: configured ? o.user : null,
    rate: o.rate,
    lastError: o.lastError,
    checkedAt: o.checkedAt,
  };
}

export function figmaRouter(client = createFigmaClient()) {
  const r = express.Router();

  r.get('/figma/status', async (req, res) => {
    if (req.query.check === '1' && keyLookup('figma')) {
      try {
        await client.me();
      } catch (e) {
        if (!(e instanceof FigmaError)) throw e; // the failure is in the status itself
      }
    }
    res.json(figmaStatus());
  });

  r.post('/figma/parse-link', express.json({ limit: '8kb' }), (req, res) => {
    try {
      res.json(parseFigmaLink((req.body as { url?: unknown } | undefined)?.url));
    } catch (e) {
      if (e instanceof FigmaLinkError) return void res.status(400).json({ error: e.message });
      throw e;
    }
  });

  return r;
}
