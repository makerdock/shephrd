import { redact } from '../redact.ts';

/**
 * Shared mechanics for the read-only provider adapters (Supabase, Cloudflare): a text cleaner that is stricter than
 * `redact()`, a per-source backoff and per-day call guard, and one HTTP call that only ever goes to a fixed host.
 * No state of its own beyond the guard an adapter creates.
 */

const EMAIL = /[A-Za-z0-9._%+-]+@[A-Za-z0-9-]+(?:\.[A-Za-z0-9-]+)+/g;
const OCTET = String.raw`(?:25[0-5]|2[0-4]\d|1\d\d|[1-9]?\d)`;
const IPV4 = new RegExp(String.raw`(?<![\w.])${OCTET}(?:\.${OCTET}){3}(?![\w]|\.\d)`, 'g');
/** Full form (eight groups), or any form with `::` (hex groups around it, optionally an IPv4 tail). Plain `12:30:00` times match neither. */
const H = '[0-9a-fA-F]{1,4}';
const IPV6 = new RegExp(
  String.raw`(?<![\w:])(?:::ffff:${OCTET}(?:\.${OCTET}){3}|(?:${H}:){7}${H}|(?:${H}:){1,7}:(?:${H}(?::${H}){0,6})?|::(?:${H}(?::${H}){0,6})?)(?![\w:])`,
  'g',
);

/** Emails and IP addresses out of a string (redact.ts has no rule for them). */
export function stripPersonal(text: string): string {
  return text.replace(EMAIL, '[email]').replace(IPV6, '[ip]').replace(IPV4, '[ip]');
}

/**
 * Provider text made safe to store or show: the literal secrets out, `redact()`, then what redact.ts has no rule for
 * (email addresses, IPv4 and IPv6 addresses), backticks out (so it can't close the fence the research brief puts it in),
 * one line, capped.
 */
export function cleanText(text: unknown, max: number, secrets: readonly (string | null | undefined)[] = []): string {
  let t = typeof text === 'string' ? text : text == null ? '' : String(text);
  for (const s of secrets) if (s && s.length >= 4) t = t.split(s).join('[redacted]');
  t = stripPersonal(redact(t));
  return t.replace(/`/g, "'").replace(/\s+/g, ' ').trim().slice(0, max);
}

export class HttpError extends Error {
  status: number;
  constructor(status: number, message: string) {
    super(message);
    this.status = status;
  }
}

export type KitFetch = (
  url: string,
  init: { method: 'GET' | 'POST'; headers: Record<string, string>; body?: string; redirect: 'error'; signal: AbortSignal },
) => Promise<{ status: number; ok: boolean; headers: { get(name: string): string | null }; json(): Promise<unknown> }>;

/** `url` parsed, or a throw unless it is https on exactly `host` with no credentials. */
export function allowHost(url: string, host: string): URL {
  let u: URL;
  try {
    u = new URL(url);
  } catch {
    throw new Error('refusing a malformed URL');
  }
  if (u.protocol !== 'https:' || u.hostname !== host || u.port || u.username || u.password) throw new Error(`refusing to call a host other than ${host}`);
  return u;
}

export interface Guard {
  /** Throws while the source is backing off or the day's cap is spent. */
  gate(sourceId: string, now: number): void;
  count(sourceId: string): void;
  fail(sourceId: string, now: number, retryAfterMs: number): void;
  ok(sourceId: string): void;
}

export function createGuard(opts: { name: string; minIntervalMs: number; callsPerDay: number; maxBackoffMs?: number }): Guard {
  const maxBackoff = opts.maxBackoffMs ?? 60 * 60_000;
  const blocked = new Map<string, { until: number; failures: number }>();
  const calls = new Map<string, { day: number; n: number }>();
  const today = (id: string, now: number) => {
    const day = Math.floor(now / 86_400_000);
    let c = calls.get(id);
    if (!c || c.day !== day) calls.set(id, (c = { day, n: 0 }));
    return c;
  };
  return {
    gate(id, now) {
      const b = blocked.get(id);
      if (b && now < b.until) throw new Error(`${opts.name} is backing off (retry in ${Math.ceil((b.until - now) / 1000)}s)`);
      if (today(id, now).n >= opts.callsPerDay) throw new Error(`${opts.name} call cap reached for today (${opts.callsPerDay})`);
    },
    count(id) {
      const c = calls.get(id);
      if (c) c.n++;
    },
    fail(id, now, retryAfterMs) {
      const failures = (blocked.get(id)?.failures ?? 0) + 1;
      blocked.set(id, { failures, until: now + Math.min(maxBackoff, Math.max(retryAfterMs, opts.minIntervalMs * 2 ** (failures - 1))) });
    },
    ok(id) {
      blocked.delete(id);
    },
  };
}

/**
 * One call to the provider's fixed host. Gated, counted, no redirects; 429/5xx and network failures back the source off.
 * Every message thrown from here is cleaned of `secret`.
 */
export async function callJson(
  doFetch: KitFetch,
  guard: Guard,
  o: { name: string; host: string; sourceId: string; now: number; url: string; method?: 'GET' | 'POST'; headers: Record<string, string>; body?: unknown; secret: string },
): Promise<unknown> {
  allowHost(o.url, o.host);
  guard.gate(o.sourceId, o.now);
  guard.count(o.sourceId);
  let res: Awaited<ReturnType<KitFetch>>;
  try {
    res = await doFetch(o.url, {
      method: o.method ?? 'GET',
      headers: { Accept: 'application/json', ...o.headers },
      ...(o.body === undefined ? {} : { body: JSON.stringify(o.body) }),
      redirect: 'error',
      signal: AbortSignal.timeout(20_000),
    });
  } catch (err) {
    guard.fail(o.sourceId, o.now, 0);
    throw new Error(cleanText(`${o.name} request failed: ${(err as Error).message}`, 200, [o.secret]));
  }
  if (res.status === 429 || res.status >= 500) {
    const ra = Number(res.headers.get('retry-after'));
    guard.fail(o.sourceId, o.now, Number.isFinite(ra) ? ra * 1000 : 0);
    throw new HttpError(res.status, `${o.name} answered ${res.status}`);
  }
  if (!res.ok) throw new HttpError(res.status, `${o.name} answered ${res.status}`);
  guard.ok(o.sourceId);
  return res.json();
}
