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

/**
 * A GET the client cancelled (the Mac app drops requests when a view scrolls away or refreshes) is normal: it is a debug
 * line, counted, and summed up in one info line every `ABORT_SUMMARY_MS`. An aborted write (POST, PUT, DELETE…) may
 * have been lost, so it stays a warning.
 */
const ABORT_SUMMARY_MS = 5 * 60_000;
const aborts = new Map<string, number>();
let abortTimer: NodeJS.Timeout | undefined;

/** Logs the pending client-abort summary now (the 5-minute timer calls it); returns the line, or null when there was none. */
export function flushClientAborts(): string | null {
  clearTimeout(abortTimer);
  abortTimer = undefined;
  if (!aborts.size) return null;
  const total = [...aborts.values()].reduce((a, b) => a + b, 0);
  const top = [...aborts].sort((a, b) => b[1] - a[1]).slice(0, 3).map(([p, n]) => `${p} ${n}`).join(', ');
  aborts.clear();
  const line = `[http] ${total} client abort${total === 1 ? '' : 's'} (the app cancelled the request), mostly ${top}`;
  console.info(line);
  return line;
}

function countClientAbort(path: string) {
  // ids in a path are tab/pane ids; group by the route's first two segments so the summary stays short.
  const key = path.split('/').slice(0, 3).join('/');
  aborts.set(key, (aborts.get(key) ?? 0) + 1);
  abortTimer ??= setTimeout(flushClientAborts, ABORT_SUMMARY_MS).unref();
}

function logFailure(id: string, method: string, path: string, status: number, ms: number, why = '') {
  // SSE streams end by the client closing; that is not a failure.
  if (status === 0 && path.endsWith('/events')) return;
  const line = `[http] ${method} ${path} → ${status || 'aborted'} in ${ms} ms (request ${id})${why ? ` — ${why}` : ''}`;
  if (status === 0 && (method === 'GET' || method === 'HEAD')) {
    console.debug(line);
    countClientAbort(path);
  } else if (status >= 500) console.error(line);
  // MCP clients probe the endpoint with GET; the 405 is the expected answer, not a problem.
  else if (status === 405 && method === 'GET' && path === '/api/composio/mcp') console.debug(line);
  else console.warn(line);
}

/** One line for a chat message that was not delivered: the route, why, and the status the app got. Never the text. */
export function logSendFailure(route: string, reason: string, status?: number): void {
  console.error(`[chat-send] ${route} failed${status ? ` (${status})` : ''}: ${reason}`);
}
