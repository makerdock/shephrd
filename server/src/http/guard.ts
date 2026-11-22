import type { NextFunction, Request, Response } from 'express';

/**
 * This server can type into agents that run with bypassed permissions, so any web page open
 * in the browser must not be able to reach it.
 *
 * - Host must be a loopback name (blocks DNS-rebinding).
 * - Mutating requests must carry `X-Shephrd: 1`. A custom header forces a CORS preflight,
 *   which we never answer, so cross-site pages cannot send it.
 * - If an Origin is present it must be our own.
 */

const LOOPBACK = new Set(['localhost', '127.0.0.1', '[::1]']);

function hostname(hostHeader: string | undefined): string {
  if (!hostHeader) return '';
  return hostHeader.startsWith('[') ? hostHeader.slice(0, hostHeader.indexOf(']') + 1) : hostHeader.split(':')[0]!;
}

export function localOnly(req: Request, res: Response, next: NextFunction) {
  if (!LOOPBACK.has(hostname(req.headers.host))) {
    res.status(403).json({ error: 'shephrd only answers on localhost' });
    return;
  }
  const origin = req.headers.origin;
  if (origin) {
    let ok = false;
    try {
      const u = new URL(origin);
      ok = LOOPBACK.has(u.hostname.includes(':') ? `[${u.hostname}]` : u.hostname);
    } catch {
      ok = false;
    }
    if (!ok) {
      res.status(403).json({ error: 'cross-origin request refused' });
      return;
    }
  }
  if (req.method !== 'GET' && req.method !== 'HEAD' && req.headers['x-shephrd'] !== '1') {
    res.status(403).json({ error: 'missing X-Shephrd header' });
    return;
  }
  next();
}
