import { randomBytes } from 'node:crypto';
import type { NextFunction, Request, Response } from 'express';
import { withRequestId } from './ring.ts';

/**
 * Every HTTP request gets an id (the app's `X-Request-Id` when it sent a sane one, else a fresh one), answered back in
 * the `X-Request-Id` header and carried on every log line written while it is served (ring.ts). A request that ends in a
 * 4xx or 5xx, or that the client dropped before it finished, is logged with its method, path (no query), status and
 * time: a failed chat send now leaves a line here. Bodies are never logged.
 */

const SANE_ID = /^[A-Za-z0-9._-]{6,64}$/;

export function requestLog(req: Request, res: Response, next: NextFunction) {
  const given = req.headers['x-request-id'];
  const id = typeof given === 'string' && SANE_ID.test(given) ? given : randomBytes(6).toString('hex');
  res.setHeader('X-Request-Id', id);
  const started = Date.now();
  // The reason a route gave (`{error}`), for the failure line. It comes from our own routes' messages, never the request.
  let reason = '';
  const json = res.json.bind(res);
  res.json = (body?: unknown) => {
    const e = (body as { error?: unknown } | null | undefined)?.error;
    if (typeof e === 'string') reason = e.slice(0, 200);
    return json(body);
  };
  // The path as routed: ids in it are tab and pane ids, not secrets. The query string is left out.
  const path = req.originalUrl.split('?')[0]!;
  withRequestId(id, () => {
    res.on('finish', () => {
      if (res.statusCode >= 400) logFailure(id, req.method, path, res.statusCode, Date.now() - started, reason);
    });
    res.on('close', () => {
      if (!res.writableFinished) logFailure(id, req.method, path, 0, Date.now() - started, 'the client went away before the answer');
    });
    next();
  });
}

function logFailure(id: string, method: string, path: string, status: number, ms: number, why = '') {
  // SSE streams end by the client closing; that is not a failure.
  if (status === 0 && path.endsWith('/events')) return;
  const line = `[http] ${method} ${path} → ${status || 'aborted'} in ${ms} ms (request ${id})${why ? ` — ${why}` : ''}`;
  if (status >= 500 || status === 0) console.error(line);
  // MCP clients probe the endpoint with GET; the 405 is the expected answer, not a problem.
  else if (status === 405 && method === 'GET' && path === '/api/composio/mcp') console.debug(line);
  else console.warn(line);
}

/** One line for a chat message that was not delivered: the route, why, and the status the app got. Never the text. */
export function logSendFailure(route: string, reason: string, status?: number): void {
  console.error(`[chat-send] ${route} failed${status ? ` (${status})` : ''}: ${reason}`);
}
