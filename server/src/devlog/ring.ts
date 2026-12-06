import { AsyncLocalStorage } from 'node:async_hooks';
import { format } from 'node:util';
import type { DevLogEntry, DevLogLevel, DevLogPage } from '@shephrd/shared';
import { redact } from '../redact.ts';

/**
 * The server's log, kept in memory for Dev mode (routes.ts): every `console.*` line (`installConsoleCapture`) in a ring
 * of the newest `CAP`, redacted when it is written, so nothing read back can hold a secret. Each line carries the id of
 * the HTTP request being served when it was logged (`withRequestId`, request-log.ts), which is how a failed send in the
 * Mac app's Requests tab is found here.
 */

const CAP = 5000;
const MAX_LINE = 2000;

const ring: DevLogEntry[] = [];
let seq = 0;
const requestIds = new AsyncLocalStorage<string>();

/** Runs `fn` with `id` as the current request id: lines logged inside (and after its awaits) are tagged with it. */
export const withRequestId = <T>(id: string, fn: () => T): T => requestIds.run(id, fn);
export const currentRequestId = (): string | undefined => requestIds.getStore();

export function record(level: DevLogLevel, text: string, at = Date.now()): DevLogEntry {
  const clean = redact(text);
  const entry: DevLogEntry = { seq: ++seq, ts: at, level, text: clean.length > MAX_LINE ? `${clean.slice(0, MAX_LINE)}…` : clean };
  const requestId = currentRequestId();
  if (requestId) entry.requestId = requestId;
  ring.push(entry);
  if (ring.length > CAP) ring.splice(0, ring.length - CAP);
  return entry;
}

let installed = false;
/** Mirrors `console.log/info/warn/error/debug` into the ring (and still prints them). Once per process. */
export function installConsoleCapture(): void {
  if (installed) return;
  installed = true;
  const levels: [keyof Console, DevLogLevel][] = [['log', 'info'], ['info', 'info'], ['warn', 'warn'], ['error', 'error'], ['debug', 'debug']];
  for (const [method, level] of levels) {
    const original = (console[method] as (...a: unknown[]) => void).bind(console);
    (console as unknown as Record<string, unknown>)[method] = (...args: unknown[]) => {
      try {
        record(level, format(...args));
      } catch {
        // logging never breaks the caller
      }
      original(...args);
    };
  }
}

const RANK: Record<DevLogLevel, number> = { debug: 0, info: 1, warn: 2, error: 3 };

export type DevLogQuery = { since?: number; limit?: number; level?: DevLogLevel; q?: string; requestId?: string };

/** Entries after `since` that match, oldest first; with no `since`, the newest `limit`. */
export function read({ since, limit = 500, level, q, requestId }: DevLogQuery = {}): DevLogPage {
  const min = level ? RANK[level] : 0;
  const needle = q?.toLowerCase();
  const cap = Math.max(1, Math.min(limit, 2000));
  const oldest = ring[0]?.seq ?? seq + 1;
  const match = (e: DevLogEntry) =>
    RANK[e.level] >= min && (!requestId || e.requestId === requestId) && (!needle || e.text.toLowerCase().includes(needle));
  const hits = ring.filter((e) => (since === undefined || e.seq > since) && match(e));
  return { entries: since === undefined ? hits.slice(-cap) : hits.slice(0, cap), next: seq, gap: since !== undefined && since + 1 < oldest };
}

/** Tests only. */
export function resetRing(): void {
  ring.length = 0;
  seq = 0;
}
