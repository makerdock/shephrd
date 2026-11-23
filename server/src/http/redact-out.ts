import type { NextFunction, Request, Response } from 'express';
import type { ServerEvent } from '@shephrd/shared';
import { redactDeep } from '../redact.ts';

/**
 * The render half of secret redaction for what the server sends (redact.ts): every SSE frame and every JSON body.
 * `apiRouter` uses both, and the LAN listener (lan/app.ts) mounts that same router, so paired phones get the same.
 */

/** One `/events` frame, redacted. */
export const sseFrame = (ev: ServerEvent) => `data: ${JSON.stringify(redactDeep(ev))}\n\n`;

/** Middleware: `res.json` redacts its body before sending. */
export function redactJsonBodies(_req: Request, res: Response, next: NextFunction) {
  const json = res.json.bind(res);
  res.json = (body?: unknown) => json(redactDeep(body));
  next();
}
