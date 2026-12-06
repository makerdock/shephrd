import { createHash } from 'node:crypto';
import type { DataSource } from '@shephrd/shared';
import { addLiteralSecret, redact } from '../../redact.ts';
import { SPIKE_FLOOR, isSpike } from '../baseline.ts';
import { resolveConnection, type ResolvedConnection } from '../connect.ts';
import { signatureOf } from '../fingerprint.ts';
import type { AdapterQuery, ScanContext, ScanResult, Signal, SourceAdapter } from './types.ts';

/**
 * PostHog (docs/plans/prod-watch.md §3), read-only, every 30 minutes, through HogQL (`POST /api/projects/:id/query/`, a
 * SELECT and nothing else: `hogql()` refuses any other statement). Signals:
 * - an event-volume drop: the last completed hour's count of a key event (`$pageview` plus the 5 most frequent custom
 *   events of the week) is more than 50% below its mean at the same hour of day over the previous days (hourly buckets,
 *   the same epoch-hour buckets the scanner's baseline keeps). Raised when the event enters a drop, not on every hour it stays in one;
 * - `$exception` autocapture groups (type + message shape): a group not in the cursor is a `new-error-group` (`crash` when
 *   an event of it was unhandled), a group whose events this hour are ≥ 3× its own 24 h hourly mean is an `error-spike`
 *   (the floor and sample rule of `baseline.ts isSpike`). The project-wide rate is the scanner's, from `errorCount`
 *   (exceptions since the last scan).
 *
 * Connections. Personal API key (`resolveConnection(source).secret('prodwatch-posthog')`) in an `Authorization` header to
 * one host: `us.posthog.com` by default, any `*.posthog.com` the source's evidence names (`host: eu.posthog.com`,
 * `region: eu`), or the self-host the source records (`self-host: https://ph.acme.dev`, https only, never an IP or local name).
 * The host is never read from event data, and redirects are an error, so the key can't be sent anywhere else.
 * The project is `project: <id>` in the evidence, else the first project the key can see.
 * Composio: off. The repo's Composio code has no PostHog slugs to verify, so a Composio-connected source goes to `error`
 * with a clear message and calls nothing (the `COMPOSIO_SLUGS_VERIFIED = false` gate Sentry uses).
 *
 * Privacy. Person properties and distinct ids are never selected, so they can't be stored. Event properties, URLs and
 * messages are untrusted: `clean()` strips the key, `distinct_id=`/`user_id=` values, emails and IPv4/IPv6 addresses (redact.ts does not), URL query strings,
 * backticks (so a value can't close the fence the pipeline puts evidence in), then redacts and length-caps.
 */

const DEFAULT_HOST = 'https://us.posthog.com';
const TOKEN_ID = 'prodwatch-posthog';

/** NOT VERIFIED: no PostHog slugs exist in the repo's composio code, so the Composio path stays off until someone checks them. */
export const COMPOSIO_SLUGS_VERIFIED = false;

export const CALLS_PER_DAY = 300;
const HOUR = 3_600_000;
const MIN_INTERVAL_MS = 30 * 60_000;
const MAX_BACKOFF_MS = 6 * HOUR;
const TOP_EVENTS = 5;
const TOP_REFRESH_MS = 24 * HOUR;
const BASELINE_DAYS = 7;
const MIN_BASELINE_DAYS = 3;
/** A key event with a typical hour below this is too quiet to say it dropped. */
const MIN_HOURLY_BASELINE = 20;
const DROP_RATIO = 0.5;
const NEW_LOOKBACK_MS = HOUR;
const TITLE_CHARS = 200;
const EXCERPT_CHARS = 400;
const MAX_SIGNALS = 20;
const MAX_GROUPS = 300;
const EVENT_NAME = /^[\w$][\w$ .:/-]{0,79}$/;

type Fetch = (
  url: string,
  init: { method: 'GET' | 'POST'; headers: Record<string, string>; body?: string; redirect: 'error'; signal: AbortSignal },
) => Promise<{ status: number; ok: boolean; headers: { get(name: string): string | null }; json(): Promise<unknown> }>;

export interface PostHogDeps {
  /** Tests only: pretend the Composio slugs are verified. Defaults to `COMPOSIO_SLUGS_VERIFIED`. */
  composioVerified?: boolean;
  fetch?: Fetch;
  connection?: typeof resolveConnection;
  callsPerDay?: number;
}

interface Cursor {
  project: number;
  /** When the last scan ran: exceptions since then are this scan's `errorCount`. */
  at: number;
  /** The last completed epoch hour whose volume was judged. */
  hour: number;
  /** Key events currently in a drop (raised once on entering). */
  dropped: string[];
  /** Short hashes of the exception groups already seen. */
  groups: string[];
  top: { at: number; events: string[] };
}

class PostHogHttpError extends Error {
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
const short = (s: string) => createHash('sha1').update(s).digest('hex').slice(0, 12);
const sqlTime = (ms: number) => new Date(ms).toISOString().slice(0, 19).replace('T', ' ');

// ---- Cleaning -------------------------------------------------------------------------------------------

const EMAIL = /[A-Za-z0-9._%+-]+@[A-Za-z0-9-]+(?:\.[A-Za-z0-9-]+)+/g;
const IPV4 = /(?<![\w.])(?:\d{1,3}\.){3}\d{1,3}(?![\w]|\.\d)/g;
// With `::` compression, or the full eight groups. Plain `a:b:c` runs (clock times) are not addresses.
const IPV6 = /(?<![\w:])(?:(?:[A-Fa-f0-9]{1,4}:){1,7}:(?:[A-Fa-f0-9]{1,4}(?::[A-Fa-f0-9]{1,4}){0,6})?|::(?:[A-Fa-f0-9]{1,4}:){0,6}[A-Fa-f0-9]{1,4}|(?:[A-Fa-f0-9]{1,4}:){7}[A-Fa-f0-9]{1,4})(?![\w:])/g;
/** `distinct_id=…`, `user_id: …`: a person's identifier written into a message. */
const PERSON_ID = /\b((?:distinct|user|person|visitor|anon(?:ymous)?|session)[_-]?id|uid)(\s*[:=]\s*)["']?(?!\[id\])[^\s"',;)}\]]+["']?/gi;
const URL_QUERY = /(\bhttps?:\/\/[^\s?#'"<>]+)[?#][^\s'"<>]*/gi;

/** A string safe to store or show: secrets and the key out, emails and IPs masked, URL queries cut, one line, no backticks, capped. */
export function clean(text: unknown, max = EXCERPT_CHARS): string {
  if (typeof text !== 'string') return '';
  return redact(text)
    .replace(URL_QUERY, '$1')
    .replace(PERSON_ID, '$1$2[id]')
    .replace(EMAIL, '[email]')
    .replace(IPV4, (m) => (m.split('.').every((o) => Number(o) <= 255) ? '[ip]' : m))
    .replace(IPV6, '[ip]')
    .replace(/`/g, "'")
    .replace(/\s+/g, ' ')
    .trim()
    .slice(0, max);
}

// ---- Host and project -----------------------------------------------------------------------------------

function isPostHogHost(hostname: string): boolean {
  return /^[a-z0-9.-]+$/.test(hostname) && (hostname === 'posthog.com' || hostname.endsWith('.posthog.com'));
}

function isPublicHost(hostname: string): boolean {
  if (!/^[a-z0-9.-]+$/.test(hostname) || !hostname.includes('.')) return false; // IPv6 literals and single labels
  if (/^\d+(\.\d+){0,3}$/.test(hostname) || /^0x/i.test(hostname)) return false;
  return !/(^|\.)(localhost|local|internal|lan|home|corp|intranet)$/.test(hostname);
}

/** The API origin for a source: https only, `posthog.com` subdomains for `host:`, the recorded self-host for `self-host:`. */
export function hostOf(source: Pick<DataSource, 'evidence'>): string {
  for (const e of source.evidence) {
    const m = /^\s*(?:posthog[ _-]?)?(self-?host|host|region)\s*[:=]\s*(\S+)\s*$/i.exec(e);
    if (!m) continue;
    const kind = m[1]!.toLowerCase();
    const value = m[2]!;
    if (kind === 'region') {
      if (/^eu$/i.test(value)) return 'https://eu.posthog.com';
      if (/^us$/i.test(value)) return DEFAULT_HOST;
      throw new Error('PostHog region must be us or eu');
    }
    let url: URL;
    try {
      url = new URL(/^https?:\/\//i.test(value) ? value : `https://${value}`);
    } catch {
      throw new Error('PostHog host is not a URL');
    }
    const name = url.hostname.toLowerCase();
    const plainHttps = url.protocol === 'https:' && !url.username && !url.password && (url.port === '' || url.port === '443');
    if (plainHttps && kind === 'host' && isPostHogHost(name)) return `https://${name}`;
    if (plainHttps && kind.startsWith('self') && isPublicHost(name)) return `https://${name}`;
    throw new Error(`PostHog host ${clean(name, 60)} is not allowed: use a posthog.com host, or record a public https self-host`);
  }
  return DEFAULT_HOST;
}

const projectOf = (source: Pick<DataSource, 'evidence'>): number | null => {
  for (const e of source.evidence) {
    const m = /\bproject(?:[ _-]?id)?\s*[:=]\s*(\d{1,12})\b/i.exec(e);
    if (m) return Number(m[1]);
  }
  return null;
};

function readCursor(raw: string | null): Cursor | null {
  if (!raw) return null;
  try {
    const c = JSON.parse(raw) as Partial<Cursor>;
    if (typeof c.project === 'number' && typeof c.at === 'number' && typeof c.hour === 'number' && Array.isArray(c.dropped) && Array.isArray(c.groups) && c.top && Array.isArray(c.top.events)) return c as Cursor;
  } catch {
    /* an unreadable cursor is a first scan */
  }
  return null;
}

/** Rows of a HogQL answer. */
const rowsOf = (raw: unknown): unknown[][] => {
  const r = (raw as { results?: unknown })?.results;
  return Array.isArray(r) ? r.filter((x): x is unknown[] => Array.isArray(x)) : [];
};

interface Group {
  title: string;
  hours: Map<number, number>;
  total: number;
  recent: number;
  firstAt: number;
  unhandled: number;
}

export function createPostHogAdapter(deps: PostHogDeps = {}): SourceAdapter {
  const doFetch: Fetch = deps.fetch ?? ((url, init) => fetch(url, init) as ReturnType<Fetch>);
  const connect = deps.connection ?? resolveConnection;
  const cap = deps.callsPerDay ?? CALLS_PER_DAY;
  const blocked = new Map<string, { until: number; failures: number }>();
  const calls = new Map<string, { day: number; n: number }>();

  type Ctx = { source: DataSource; now: number; conn: ResolvedConnection; origin: string };

  function gate(sourceId: string, now: number) {
    const b = blocked.get(sourceId);
    if (b && now < b.until) throw new Error(`PostHog is backing off (retry in ${Math.ceil((b.until - now) / 1000)}s)`);
    const day = Math.floor(now / 86_400_000);
    const c = calls.get(sourceId);
    if (!c || c.day !== day) calls.set(sourceId, { day, n: 0 });
    if (calls.get(sourceId)!.n >= cap) throw new Error(`PostHog call cap reached for today (${cap})`);
  }

  function backoff(sourceId: string, now: number, retryAfterMs: number) {
    const failures = (blocked.get(sourceId)?.failures ?? 0) + 1;
    blocked.set(sourceId, { failures, until: now + Math.min(MAX_BACKOFF_MS, Math.max(retryAfterMs, MIN_INTERVAL_MS * 2 ** (failures - 1))) });
  }

  /** One request to the PostHog API. The key is read for this call only and goes nowhere but the header. */
  async function call(ctx: Ctx, method: 'GET' | 'POST', path: string, body?: unknown): Promise<unknown> {
    const { source, now, conn } = ctx;
    gate(source.id, now);
    if (conn.via === 'composio') {
      if (!(deps.composioVerified ?? COMPOSIO_SLUGS_VERIFIED)) throw new Error('PostHog through Composio is not verified yet (its tool slugs were not checked against Composio): connect PostHog with a personal API key');
      throw new Error('PostHog through Composio has no allowlisted read');
    }
    if (conn.via !== 'secret') throw new Error('PostHog needs a personal API key');
    const token = conn.secret(TOKEN_ID);
    if (!token) throw new Error('POSTHOG_PERSONAL_API_KEY is not set');
    addLiteralSecret(token);
    calls.get(source.id)!.n++;
    const headers: Record<string, string> = { Authorization: `Bearer ${token}`, Accept: 'application/json' };
    if (body !== undefined) headers['Content-Type'] = 'application/json';
    const res = await doFetch(`${ctx.origin}${path}`, { method, headers, ...(body !== undefined ? { body: JSON.stringify(body) } : {}), redirect: 'error', signal: AbortSignal.timeout(30_000) });
    if (res.status === 429 || res.status >= 500) {
      backoff(source.id, now, num(res.headers.get('retry-after')) * 1000);
      throw new PostHogHttpError(res.status, `PostHog answered ${res.status}`);
    }
    if (!res.ok) throw new PostHogHttpError(res.status, `PostHog answered ${res.status}`);
    blocked.delete(source.id);
    return res.json();
  }

  /** A read-only HogQL SELECT. Everything interpolated into `sql` is a number or a validated event name. */
  async function hogql(ctx: Ctx, project: number, sql: string): Promise<unknown[][]> {
    if (!/^\s*SELECT\b/i.test(sql) || /;/.test(sql)) throw new Error('PostHog adapter only runs a single SELECT');
    return rowsOf(await call(ctx, 'POST', `/api/projects/${project}/query/`, { query: { kind: 'HogQLQuery', query: sql } }));
  }

  async function projectFor(ctx: Ctx, known: number | null): Promise<number> {
    if (known) return known;
    const raw = (await call(ctx, 'GET', '/api/projects/')) as { results?: { id?: unknown }[] };
    const id = (Array.isArray(raw?.results) ? raw.results : []).map((p) => Number(p?.id)).find((n) => Number.isInteger(n) && n > 0);
    if (!id) throw new Error('The PostHog key can see no project');
    return id;
  }

  async function topEvents(ctx: Ctx, project: number): Promise<string[]> {
    const rows = await hogql(ctx, project, `SELECT event, count() AS c FROM events WHERE timestamp >= toDateTime('${sqlTime(ctx.now - BASELINE_DAYS * 24 * HOUR)}') AND event != '$exception' GROUP BY event ORDER BY c DESC LIMIT 40`);
    const names = rows.map((r) => r[0]).filter((n): n is string => typeof n === 'string' && EVENT_NAME.test(n));
    const custom = names.filter((n) => !n.startsWith('$')).slice(0, TOP_EVENTS);
    return ['$pageview', ...custom];
  }

  /** Hourly counts per key event over the last week: event → epoch hour → count. */
  async function volume(ctx: Ctx, project: number, events: string[]): Promise<Map<string, Map<number, number>>> {
    const list = events.map((e) => `'${e.replace(/['\\]/g, '')}'`).join(', ');
    const rows = await hogql(ctx, project, `SELECT event, toUnixTimestamp(toStartOfHour(timestamp)) AS h, count() AS c FROM events WHERE timestamp >= toDateTime('${sqlTime(ctx.now - (BASELINE_DAYS * 24 + 1) * HOUR)}') AND event IN (${list}) GROUP BY event, h LIMIT 5000`);
    const out = new Map<string, Map<number, number>>();
    for (const [event, h, c] of rows) {
      if (typeof event !== 'string') continue;
      const hour = Math.floor(num(h) / 3600);
      const m = out.get(event) ?? new Map<number, number>();
      m.set(hour, (m.get(hour) ?? 0) + num(c));
      out.set(event, m);
    }
    return out;
  }

  function dropOf(buckets: Map<number, number> | undefined, all: Map<string, Map<number, number>>, hour: number): { cur: number; mean: number; days: number } | null {
    if (!buckets) return null;
    let earliest = Infinity;
    for (const m of all.values()) for (const h of m.keys()) earliest = Math.min(earliest, h);
    const samples: number[] = [];
    for (let d = 1; d <= BASELINE_DAYS; d++) {
      const h = hour - 24 * d;
      if (h >= earliest) samples.push(buckets.get(h) ?? 0);
    }
    if (samples.length < MIN_BASELINE_DAYS) return null;
    const mean = samples.reduce((a, b) => a + b, 0) / samples.length;
    return { cur: buckets.get(hour) ?? 0, mean, days: samples.length };
  }

  /** `$exception` events since `from`, grouped by the normalised message shape. */
  async function exceptions(ctx: Ctx, project: number, from: number, lastScan: number): Promise<Map<string, Group>> {
    const rows = await hogql(
      ctx,
      project,
      `SELECT properties.$exception_type AS t, properties.$exception_message AS m, toUnixTimestamp(toStartOfHour(timestamp)) AS h, count() AS c, countIf(timestamp >= toDateTime('${sqlTime(lastScan)}')) AS recent, toUnixTimestamp(min(timestamp)) AS first_at, countIf(properties.$exception_handled = false) AS unhandled FROM events WHERE event = '$exception' AND timestamp >= toDateTime('${sqlTime(from)}') GROUP BY t, m, h ORDER BY c DESC LIMIT 1000`,
    );
    const groups = new Map<string, Group>();
    for (const [t, m, h, c, recent, firstAt, unhandled] of rows) {
      const type = clean(typeof t === 'string' ? t : '', 80) || 'Error';
      const title = clean(`${type}: ${clean(typeof m === 'string' ? m : '', 300)}`, TITLE_CHARS);
      const sig = signatureOf(title);
      const g = groups.get(sig) ?? { title, hours: new Map(), total: 0, recent: 0, firstAt: Infinity, unhandled: 0 };
      const hour = Math.floor(num(h) / 3600);
      g.hours.set(hour, (g.hours.get(hour) ?? 0) + num(c));
      g.total += num(c);
      g.recent += num(recent);
      g.firstAt = Math.min(g.firstAt, num(firstAt) * 1000);
      g.unhandled += num(unhandled);
      groups.set(sig, g);
    }
    return groups;
  }

  const describeGroup = (g: Group): string[] => [g.title, clean(`events in the window: ${g.total}, since the last scan: ${g.recent}${g.unhandled ? `, unhandled: ${g.unhandled}` : ''}`, EXCERPT_CHARS)];

  async function setup(source: DataSource, now: number, cursor: Cursor | null): Promise<Ctx & { project: number }> {
    const conn = connect(source);
    if (!conn) throw new Error('PostHog is not connected');
    const ctx: Ctx = { source, now, conn, origin: hostOf(source) };
    const project = await projectFor(ctx, projectOf(source) ?? cursor?.project ?? null);
    return { ...ctx, project };
  }

  return {
    kind: 'posthog',
    minIntervalMs: MIN_INTERVAL_MS,
    defaultCadenceMs: MIN_INTERVAL_MS,
    external: true,

    async scan(sc: ScanContext): Promise<ScanResult> {
      const cursor = readCursor(sc.cursor);
      const now = sc.now;
      const ctx = await setup(sc.source, now, cursor);
      const project = ctx.project;
      const signals: Signal[] = [];

      // Key events: refreshed daily.
      let top = cursor?.top ?? { at: 0, events: [] };
      if (!top.events.length || now - top.at >= TOP_REFRESH_MS) top = { at: now, events: await topEvents(ctx, project) };

      // Volume: judged once per completed hour.
      const hour = Math.floor(now / HOUR) - 1;
      let dropped = cursor?.dropped ?? [];
      let judged = cursor?.hour ?? 0;
      if (hour > judged) {
        const all = await volume(ctx, project, top.events);
        const now_dropped: string[] = [];
        for (const event of top.events) {
          const d = dropOf(all.get(event), all, hour);
          if (!d || d.mean < MIN_HOURLY_BASELINE || d.cur >= d.mean * DROP_RATIO) continue;
          now_dropped.push(event);
          if (dropped.includes(event)) continue;
          const pct = Math.round((1 - d.cur / d.mean) * 100);
          signals.push({
            kind: 'volume-drop',
            signature: signatureOf(`event volume drop: ${clean(event, 80)}`),
            severity: d.cur === 0 ? 'high' : 'medium',
            count: 1,
            evidence: [
              clean(`${event}: ${d.cur} events in the hour ending ${new Date((hour + 1) * HOUR).toISOString().slice(11, 16)} UTC`, TITLE_CHARS),
              clean(`${pct}% below the ${d.mean.toFixed(1)} mean for the same hour of day over the previous ${d.days} days (drop at more than ${DROP_RATIO * 100}%)`, EXCERPT_CHARS),
            ],
          });
        }
        dropped = now_dropped;
        judged = hour;
      }

      // Exceptions.
      const groups = await exceptions(ctx, project, now - 24 * HOUR, cursor?.at ?? now);
      const seen = new Set(cursor?.groups ?? []);
      const nowHour = Math.floor(now / HOUR);
      let errorCount = 0;
      const fresh: Signal[] = [];
      const spikes: Signal[] = [];
      for (const [sig, g] of groups) {
        if (cursor) errorCount += g.recent; // the first scan only learns
        const id = short(sig);
        const isNew = cursor ? !seen.has(id) : now - g.firstAt <= NEW_LOOKBACK_MS;
        if (isNew) {
          fresh.push({ kind: 'new-error-group', signature: sig, severity: g.unhandled > 0 ? 'high' : 'medium', count: Math.max(1, g.recent || g.total), crash: g.unhandled > 0, evidence: describeGroup(g) });
          continue;
        }
        const hourCount = g.hours.get(nowHour) ?? 0;
        let prior = 0;
        for (let k = 1; k <= 23; k++) prior += g.hours.get(nowHour - k) ?? 0;
        const baseline = prior / 23;
        if (isSpike({ hourCount, baseline, scanSample: g.recent })) {
          spikes.push({
            kind: 'error-spike',
            signature: `issue: ${sig}`,
            severity: 'high',
            count: hourCount,
            evidence: [g.title, clean(`${hourCount} events this hour; this group's 24 h hourly mean is ${baseline.toFixed(1)} (floor ${SPIKE_FLOOR})`, EXCERPT_CHARS)],
          });
        }
      }
      signals.push(...fresh, ...spikes);

      const nextGroups = [...new Set([...(cursor?.groups ?? []), ...[...groups.keys()].map(short)])].slice(-MAX_GROUPS);
      const next: Cursor = { project, at: now, hour: judged, dropped, groups: nextGroups, top };
      return { signals: signals.slice(0, MAX_SIGNALS), cursor: JSON.stringify(next), errorCount };
    },

    async query(q: AdapterQuery): Promise<string[]> {
      const cursor = readCursor(q.source.cursor);
      const ctx = await setup(q.source, q.now, cursor);
      const groups = await exceptions(ctx, ctx.project, q.now - Math.max(1, q.sinceMinutes) * 60_000, q.now);
      const needle = (q.query ?? '').replace(/[\r\n]+/g, ' ').slice(0, 200).toLowerCase();
      const lines: string[] = [];
      for (const g of [...groups.values()].sort((a, b) => b.total - a.total)) {
        if (needle && !g.title.toLowerCase().includes(needle)) continue;
        lines.push(clean(`${g.title} (events: ${g.total}${g.unhandled ? `, unhandled: ${g.unhandled}` : ''}; first seen ${new Date(g.firstAt).toISOString().slice(0, 16)}Z)`, EXCERPT_CHARS));
      }
      return lines.slice(0, q.limit);
    },
  };
}

export const adapter: SourceAdapter = createPostHogAdapter();
