import { redact } from '../../redact.ts';
import { SPIKE_FLOOR, isSpike } from '../baseline.ts';
import type { ResolvedConnection } from '../connect.ts';
import { fingerprint, signatureOf } from '../fingerprint.ts';
import type { ScanResult, Signal } from './types.ts';

/**
 * What the three log adapters (datadog.ts, betterstack.ts, axiom.ts) share: text cleaning, the HTTP call with its
 * per-source backoff and per-day cap, and turning a page of error log events into signals with a cursor. A provider file
 * only knows its own request and response shapes.
 *
 * Log text is untrusted. `createClean` runs `redact()` (secret shapes), then removes emails and IPv4/IPv6 addresses
 * (redact.ts does not cover those), then the literal keys this one call used, then caps the length. Keys are read for one
 * call (`LogClient.call`) and never kept.
 */

export const CALLS_PER_DAY = 600;
const MIN_INTERVAL_MS = 10 * 60_000;
const MAX_BACKOFF_MS = 60 * 60_000;
const DAY_MS = 86_400_000;
const HOUR_MS = 3_600_000;
export const LOOKBACK_MS = DAY_MS;
export const PAGE_LIMIT = 100;
const MAX_GROUPS = 100;
const MAX_SIGNALS = 20;
const MESSAGE_CHARS = 300;
const EXCERPT_CHARS = 400;
const STACK_LINES = 8;

// ---- Cleaning -----------------------------------------------------------------------------------------

const EMAIL = /[A-Za-z0-9._%+-]+@[A-Za-z0-9-]+(?:\.[A-Za-z0-9-]+)+/g;
const OCTET = String.raw`(?:25[0-5]|2[0-4]\d|1\d\d|[1-9]?\d)`;
const IPV4 = new RegExp(String.raw`(?<![\w.])${OCTET}(?:\.${OCTET}){3}(?![\w]|\.\d)`, 'g');
/** Full form (eight groups), or any form with `::` (hex groups around it, optionally an IPv4 tail). Plain `12:30:00` times match neither. */
const H = '[0-9a-fA-F]{1,4}';
const IPV6 = new RegExp(
  String.raw`(?<![\w:])(?:(?:${H}:){7}${H}|(?:${H}:){1,7}:(?:${H}(?::${H}){0,6})?|::(?:${H}(?::${H}){0,6})?|::ffff:${OCTET}(?:\.${OCTET}){3})(?![\w:])`,
  'g',
);

/** Emails and IP addresses out of a string. */
export function stripPersonal(text: string): string {
  return text.replace(EMAIL, '[email]').replace(IPV6, (m) => (/[0-9a-fA-F]/.test(m) || m.includes('::') ? '[ip]' : m)).replace(IPV4, '[ip]');
}

/** A one-line, redacted, bounded version of untrusted text, with `secrets` (this call's literal keys) removed wherever they appear. */
export function createClean(secrets: readonly string[]): (text: unknown, max: number) => string {
  const literals = secrets.filter((s) => s.length >= 4).sort((a, b) => b.length - a.length);
  return (text, max) => {
    if (typeof text !== 'string') return '';
    let out = text;
    for (const s of literals) if (out.includes(s)) out = out.split(s).join('[redacted]');
    out = stripPersonal(redact(out));
    for (const s of literals) if (out.includes(s)) out = out.split(s).join('[redacted]');
    return out.replace(/\s+/g, ' ').trim().slice(0, max);
  };
}

/** Pushes `new Date(ms)` text through a provider's own time field: a finite epoch ms, or 0 when it can't be read. */
export const timeOf = (v: unknown): number => {
  const t = typeof v === 'number' ? v : typeof v === 'string' ? Date.parse(v) : NaN;
  return Number.isFinite(t) ? t : 0;
};

// ---- Events -------------------------------------------------------------------------------------------

/** One log event, already cleaned and capped. */
export interface LogEvent {
  time: number;
  level: string;
  message: string;
  stack: string[];
  service?: string;
}

const ERROR_LEVELS = /^(?:error|err|fatal|critical|crit|alert|emerg(?:ency)?|severe|panic)$/i;
const CRASH_TEXT = /\b(?:panic|fatal|segfault|segmentation fault|out of memory|oom|unhandled(?:rejection)?)\b/i;
const ERROR_TEXT = /\b(?:error|exception|fatal|panic|failed)\b/i;

/** Builds a cleaned event; `stack` may be a multi-line string or lines. */
export function makeEvent(clean: ReturnType<typeof createClean>, raw: { time: number; level?: unknown; message?: unknown; stack?: unknown; service?: unknown }): LogEvent {
  const lines = (Array.isArray(raw.stack) ? raw.stack : typeof raw.stack === 'string' ? raw.stack.split('\n') : []).filter((l): l is string => typeof l === 'string');
  return {
    time: raw.time,
    level: clean(raw.level, 20).toLowerCase(),
    message: clean(raw.message, MESSAGE_CHARS),
    stack: lines.slice(0, STACK_LINES).map((l) => clean(l, 200)).filter(Boolean),
    ...(typeof raw.service === 'string' && raw.service ? { service: clean(raw.service, 60) } : {}),
  };
}

/** Whether an event is an error: an error level, or a level-less line that reads like one. */
export const isErrorEvent = (e: LogEvent): boolean => (e.level ? ERROR_LEVELS.test(e.level) : ERROR_TEXT.test(e.message));

/** The `query()` line for an event. */
export const lineOf = (e: LogEvent): string => `${new Date(e.time).toISOString()} ${e.level || 'log'}${e.service ? ` ${e.service}` : ''}: ${e.message}`.slice(0, EXCERPT_CHARS);

/** `query()`: lines that contain the text (case-insensitive), at most `limit`. */
export function filterLines(events: readonly LogEvent[], text: string | undefined, limit: number): string[] {
  const needle = (text ?? '').replace(/[\r\n]+/g, ' ').slice(0, 200).toLowerCase().trim();
  const lines = events.map(lineOf);
  return (needle ? lines.filter((l) => l.toLowerCase().includes(needle)) : lines).slice(0, limit);
}

// ---- HTTP, backoff, call cap -------------------------------------------------------------------------

export type LogFetch = (
  url: string,
  init: { method: 'GET' | 'POST'; headers: Record<string, string>; body?: string; redirect: 'error'; signal: AbortSignal },
) => Promise<{ status: number; ok: boolean; headers: { get(name: string): string | null }; json(): Promise<unknown> }>;

export class HttpError extends Error {
  status: number;
  constructor(status: number, message: string) {
    super(message);
    this.status = status;
  }
}

const num = (v: unknown) => {
  const n = Number(v);
  return Number.isFinite(n) ? n : 0;
};

export interface LogClientOptions {
  label: string;
  fetch?: LogFetch;
  /** Only these hostnames are ever called. */
  hosts: ReadonlySet<string>;
  callsPerDay?: number;
}

export interface Callee {
  sourceId: string;
  now: number;
  conn: ResolvedConnection | null;
}

export interface Request {
  url: string;
  method: 'GET' | 'POST';
  headers: Record<string, string>;
  body?: string;
}

export function createLogClient(opts: LogClientOptions) {
  const { label, hosts } = opts;
  const cap = opts.callsPerDay ?? CALLS_PER_DAY;
  const doFetch: LogFetch = opts.fetch ?? ((url, init) => fetch(url, init) as ReturnType<LogFetch>);
  const blocked = new Map<string, { until: number; failures: number }>();
  const calls = new Map<string, { day: number; n: number }>();

  function gate(sourceId: string, now: number) {
    const b = blocked.get(sourceId);
    if (b && now < b.until) throw new Error(`${label} is backing off (retry in ${Math.ceil((b.until - now) / 1000)}s)`);
    const day = Math.floor(now / DAY_MS);
    const c = calls.get(sourceId);
    if (!c || c.day !== day) calls.set(sourceId, { day, n: 0 });
    if (calls.get(sourceId)!.n >= cap) throw new Error(`${label} call cap reached for today (${cap})`);
  }

  function backoff(sourceId: string, now: number, retryAfterMs: number) {
    const failures = (blocked.get(sourceId)?.failures ?? 0) + 1;
    blocked.set(sourceId, { failures, until: now + Math.min(MAX_BACKOFF_MS, Math.max(retryAfterMs, MIN_INTERVAL_MS * 2 ** (failures - 1))) });
  }

  return {
    /**
     * One API call. `keyIds` are the registry ids of the keys it needs; they are read here, used for the request and for
     * cleaning what comes back, and dropped when the call ends. `build` gets them in order; `parse` gets the JSON and a
     * cleaner that already knows them, so nothing it returns can hold one.
     */
    async call<T>(c: Callee, keyIds: readonly string[], build: (keys: string[]) => Request, parse: (json: unknown, clean: ReturnType<typeof createClean>) => T): Promise<T> {
      if (!c.conn) throw new Error(`${label} is not connected`);
      if (c.conn.via !== 'secret') throw new Error(`${label} connects with an API key only`);
      gate(c.sourceId, c.now);
      let keys: string[] = keyIds.map((id) => (c.conn as Extract<ResolvedConnection, { via: 'secret' }>).secret(id) ?? '');
      const missing = keyIds.filter((_, i) => !keys[i]);
      if (missing.length) {
        keys = [];
        throw new Error(`${label} key not set (${missing.join(', ')})`);
      }
      const clean = createClean(keys);
      try {
        const req = build(keys);
        const host = new URL(req.url).hostname;
        if (!hosts.has(host)) throw new Error(`${label}: ${host} is not an allowed host`);
        calls.get(c.sourceId)!.n++;
        const res = await doFetch(req.url, { method: req.method, headers: req.headers, body: req.body, redirect: 'error', signal: AbortSignal.timeout(20_000) });
        if (res.status === 429 || res.status >= 500) {
          backoff(c.sourceId, c.now, num(res.headers.get('retry-after')) * 1000);
          throw new HttpError(res.status, `${label} answered ${res.status}`);
        }
        if (!res.ok) throw new HttpError(res.status, `${label} answered ${res.status}`);
        blocked.delete(c.sourceId);
        return parse(await res.json(), clean);
      } catch (err) {
        if (err instanceof HttpError) throw err;
        throw new Error(clean(`${label}: ${(err as Error)?.message ?? 'request failed'}`, 200));
      } finally {
        keys = [];
      }
    },
  };
}

// ---- Cursor and signals ---------------------------------------------------------------------------------

/** What a scan remembers: where to resume, and per error group its event counts per epoch hour (24 h). Hashes and counts only, no log text. */
export interface LogCursor {
  since: number;
  groups: Record<string, Record<string, number>>;
}

export function readCursor(raw: string | null): LogCursor | null {
  if (!raw) return null;
  try {
    const c = JSON.parse(raw) as Partial<LogCursor>;
    if (typeof c.since === 'number' && c.groups && typeof c.groups === 'object') return c as LogCursor;
  } catch {
    /* an unreadable cursor is a first scan */
  }
  return null;
}

/** The window a scan reads: from the cursor (never more than 24 h back) to now. */
export const sinceOf = (cursor: LogCursor | null, now: number): number => Math.max(cursor?.since ?? 0, now - LOOKBACK_MS);

/**
 * Error events (oldest first) → signals. The first scan only learns: its groups and hourly counts become the baseline.
 * Later scans raise `new-error-group` for a group the cursor never saw (`crash` for fatal/panic ones) and `error-spike`
 * for a known group whose events this hour are ≥ 3× its own mean over the 23 hours before it (baseline.ts `isSpike`:
 * same floor and minimum sample). `errorCount` is the events since the last scan, for the scanner's hourly baseline.
 */
export function analyse(allEvents: readonly LogEvent[], cursor: LogCursor | null, now: number): ScanResult {
  const events = allEvents.filter((e) => e.time > 0 && (!cursor || e.time >= cursor.since) && isErrorEvent(e));
  const groups: LogCursor['groups'] = cursor ? { ...cursor.groups } : {};
  const nowHour = Math.floor(now / HOUR_MS);
  const scan = new Map<string, { sig: string; events: LogEvent[] }>();
  let latest = cursor?.since ?? 0;
  for (const e of events) {
    const sig = signatureOf(e.message, e.stack);
    const key = fingerprint('log', 'group', sig);
    const g = scan.get(key) ?? { sig, events: [] };
    g.events.push(e);
    scan.set(key, g);
    latest = Math.max(latest, e.time + 1);
  }

  const signals: Signal[] = [];
  for (const [key, g] of scan) {
    const known = key in groups;
    const hours = known ? { ...groups[key]! } : {};
    for (const e of g.events) {
      const h = String(Math.floor(e.time / HOUR_MS));
      hours[h] = (hours[h] ?? 0) + 1;
    }
    for (const h of Object.keys(hours)) if (Number(h) < nowHour - 24) delete hours[h];
    const first = g.events[0]!;
    const frame = first.stack[0] ? `top frame: ${first.stack[0]}` : '';
    const detail = [`${g.events.length} events since the last scan`, first.service ? `service: ${first.service}` : '', frame].filter(Boolean).join('; ');
    if (cursor && !known) {
      const crash = g.events.some((e) => /^(?:fatal|critical|crit|alert|emerg(?:ency)?|panic)$/i.test(e.level) || CRASH_TEXT.test(e.message));
      signals.push({ kind: 'new-error-group', signature: g.sig, severity: crash ? 'high' : 'medium', count: g.events.length, crash, evidence: [first.message, detail.slice(0, EXCERPT_CHARS)] });
    } else if (cursor) {
      const hourCount = hours[String(nowHour)] ?? 0;
      let prior = 0;
      for (let h = nowHour - 23; h < nowHour; h++) prior += hours[String(h)] ?? 0;
      const baseline = prior / 23;
      if (isSpike({ hourCount, baseline, scanSample: g.events.length })) {
        signals.push({
          kind: 'error-spike',
          signature: `group: ${g.sig}`,
          severity: 'high',
          count: hourCount,
          evidence: [first.message, `${hourCount} events this hour; this group's 23 h hourly mean is ${baseline.toFixed(1)} (floor ${SPIKE_FLOOR}). ${detail}`.slice(0, EXCERPT_CHARS)],
        });
      }
    }
    delete groups[key]; // re-insert last: the oldest groups are the ones pruned
    groups[key] = hours;
  }
  for (const k of Object.keys(groups).slice(0, Math.max(0, Object.keys(groups).length - MAX_GROUPS))) delete groups[k];

  const next: LogCursor = { since: latest || (cursor?.since ?? now), groups };
  return { signals: signals.slice(0, MAX_SIGNALS), cursor: JSON.stringify(next), errorCount: cursor ? events.length : 0 };
}
