import { redact } from '../../redact.ts';
import { SPIKE_FLOOR, isSpike } from '../baseline.ts';
import { resolveConnection, type ResolvedConnection } from '../connect.ts';
import { signatureOf } from '../fingerprint.ts';
import type { AdapterQuery, ScanContext, ScanResult, Signal, SourceAdapter } from './types.ts';

/**
 * Sentry (docs/plans/prod-watch.md §3), read-only, every 10 minutes. Signals:
 * - a new issue group (`id` above the cursor's highest id): `new-error-group`, `crash` when it is unhandled or fatal, so a
 *   brand-new crash group is allowed through the 24 h learning window;
 * - an issue whose events this hour are ≥ 3× its own 24 h hourly baseline (`error-spike`, the same floor and sample rule
 *   as `baseline.ts isSpike`); the project-wide rate is the scanner's, from `errorCount` (events since the last scan,
 *   summed over the per-issue count deltas);
 * - a crash-free session rate that fell 2 points or more below the preceding hours' mean, when release health exists.
 *
 * Connections. API token (`resolveConnection(source).secret('prodwatch-sentry')`): `https://sentry.io/api/0` only (a fixed
 * host, no redirects, so the token can't be sent anywhere else), `Authorization` header, never in a URL, error or log.
 * Composio: only through `COMPOSIO_READ_SLUGS` below, then `isReadOnlySlug` again in `resolveConnection`.
 *
 * Everything from Sentry (titles, culprits, exception messages, breadcrumbs) is untrusted text: it passes `redact()` and is
 * length-capped here, and the pipeline fences it as data before any model sees it.
 */

const API = 'https://sentry.io/api/0';
const TOKEN_ID = 'prodwatch-sentry';

/** Read-only Composio tools this adapter may call. A slug not listed here is refused before `execute`. */
export const COMPOSIO_READ_SLUGS: ReadonlySet<string> = new Set(['SENTRY_LIST_YOUR_ORGANIZATIONS', 'SENTRY_LIST_AN_ORGANIZATIONS_ISSUES']);

/**
 * NOT VERIFIED: the repo's composio code has no Sentry slugs, and these two were written from memory of Composio's Sentry
 * toolkit, never checked against its live tool list (COMPOSIO_SEARCH_TOOLS). While this is false the Composio path is off:
 * a Composio-connected Sentry source goes to `error` with a clear message and calls nothing, so no slug that may not exist
 * is ever sent. Flip it to true only after checking both slugs, and their argument names, against Composio.
 */
export const COMPOSIO_SLUGS_VERIFIED = false;

export const CALLS_PER_DAY = 600;
const MAX_BACKOFF_MS = 60 * 60_000;
const MIN_INTERVAL_MS = 10 * 60_000;
const ISSUE_LIMIT = 100;
const NEW_LOOKBACK_MS = 60 * 60_000;
const CRASH_FREE_DROP = 0.02;
const TITLE_CHARS = 200;
const FIELD_CHARS = 160;
const EXCERPT_CHARS = 400;
const MAX_SIGNALS = 20;

type Fetch = (url: string, init: { headers: Record<string, string>; redirect: 'error'; signal: AbortSignal }) => Promise<{ status: number; ok: boolean; headers: { get(name: string): string | null }; json(): Promise<unknown> }>;

export interface SentryDeps {
  /** Tests only: pretend the Composio slugs are verified. Defaults to `COMPOSIO_SLUGS_VERIFIED`. */
  composioVerified?: boolean;
  fetch?: Fetch;
  connection?: typeof resolveConnection;
}

interface Issue {
  id: string;
  shortId?: string;
  title?: string;
  culprit?: string;
  level?: string;
  count?: string | number;
  userCount?: number;
  firstSeen?: string;
  lastSeen?: string;
  isUnhandled?: boolean;
  metadata?: { type?: string; value?: string; filename?: string; function?: string };
  project?: { slug?: string };
  firstRelease?: { version?: string } | null;
  lastRelease?: { version?: string } | null;
  stats?: Record<string, [number, number][]>;
}

interface Cursor {
  org: string;
  maxId: number;
  /** Event totals per issue at the last scan, to turn totals into this scan's events. */
  counts: Record<string, number>;
}

class SentryHttpError extends Error {
  status: number;
  constructor(status: number, message: string) {
    super(message);
    this.status = status;
  }
}

const cap = (s: unknown, n: number) => (typeof s === 'string' ? redact(s).replace(/\s+/g, ' ').trim().slice(0, n) : '');
const num = (v: unknown) => {
  const n = Number(v);
  return Number.isFinite(n) ? n : 0;
};

function readCursor(raw: string | null): Cursor | null {
  if (!raw) return null;
  try {
    const c = JSON.parse(raw) as Partial<Cursor>;
    if (typeof c.org === 'string' && typeof c.maxId === 'number' && c.counts && typeof c.counts === 'object') return c as Cursor;
  } catch {
    /* an unreadable cursor is a first scan */
  }
  return null;
}

/** The array a Composio result carries, whichever of its usual envelopes it came in. */
function listOf(raw: unknown): unknown[] {
  let v: unknown = raw;
  for (let i = 0; i < 3 && v && !Array.isArray(v) && typeof v === 'object'; i++) {
    const o = v as Record<string, unknown>;
    v = o.data ?? o.details ?? o.items ?? o.results ?? o.response_data ?? v;
    if (Array.isArray(v)) break;
    if (v === o) break;
  }
  return Array.isArray(v) ? v : [];
}

export function createSentryAdapter(deps: SentryDeps = {}): SourceAdapter {
  const doFetch: Fetch = deps.fetch ?? ((url, init) => fetch(url, init) as ReturnType<Fetch>);
  const connect = deps.connection ?? resolveConnection;
  /** Per source: no calls before `until` (after a 429/5xx), and how many failures in a row. */
  const blocked = new Map<string, { until: number; failures: number }>();
  const calls = new Map<string, { day: number; n: number }>();

  function gate(sourceId: string, now: number) {
    const b = blocked.get(sourceId);
    if (b && now < b.until) throw new Error(`Sentry is backing off (retry in ${Math.ceil((b.until - now) / 1000)}s)`);
    const day = Math.floor(now / 86_400_000);
    const c = calls.get(sourceId);
    if (!c || c.day !== day) calls.set(sourceId, { day, n: 0 });
    if (calls.get(sourceId)!.n >= CALLS_PER_DAY) throw new Error(`Sentry call cap reached for today (${CALLS_PER_DAY})`);
  }

  function counted(sourceId: string) {
    calls.get(sourceId)!.n++;
  }

  function backoff(sourceId: string, now: number, retryAfterMs: number) {
    const failures = (blocked.get(sourceId)?.failures ?? 0) + 1;
    blocked.set(sourceId, { failures, until: now + Math.min(MAX_BACKOFF_MS, Math.max(retryAfterMs, MIN_INTERVAL_MS * 2 ** (failures - 1))) });
  }

  /** One GET against the Sentry API, or one allowlisted Composio read. Returns parsed JSON. */
  async function get(ctx: { sourceId: string; now: number; conn: ResolvedConnection }, path: string, composio: { slug: string; args: Record<string, unknown> }): Promise<unknown> {
    const { sourceId, now, conn } = ctx;
    gate(sourceId, now);
    counted(sourceId);
    if (conn.via === 'composio') {
      if (!(deps.composioVerified ?? COMPOSIO_SLUGS_VERIFIED)) throw new Error('Sentry through Composio is not verified yet (its tool slugs were not checked against Composio): connect Sentry with an auth token');
      if (!COMPOSIO_READ_SLUGS.has(composio.slug)) throw new Error(`Prod watch's Sentry adapter does not call ${composio.slug}`);
      return conn.execute(composio.slug, composio.args);
    }
    if (conn.via !== 'secret') throw new Error('Sentry needs an auth token or a Composio connection');
    const token = conn.secret(TOKEN_ID);
    if (!token) throw new Error('SENTRY_AUTH_TOKEN is not set');
    const res = await doFetch(`${API}${path}`, { headers: { Authorization: `Bearer ${token}`, Accept: 'application/json' }, redirect: 'error', signal: AbortSignal.timeout(20_000) });
    if (res.status === 429 || res.status >= 500) {
      const ra = num(res.headers.get('retry-after')) * 1000;
      backoff(sourceId, now, ra);
      throw new SentryHttpError(res.status, `Sentry answered ${res.status}`);
    }
    if (!res.ok) throw new SentryHttpError(res.status, `Sentry answered ${res.status}`);
    blocked.delete(sourceId);
    return res.json();
  }

  async function orgOf(ctx: { sourceId: string; now: number; conn: ResolvedConnection }, known: string | undefined): Promise<string> {
    if (known) return known;
    const orgs = listOf(await get(ctx, '/organizations/', { slug: 'SENTRY_LIST_YOUR_ORGANIZATIONS', args: {} })) as { slug?: string }[];
    const slug = orgs.find((o) => typeof o?.slug === 'string')?.slug;
    if (!slug || !/^[\w.-]+$/.test(slug)) throw new Error('The Sentry token can see no organization');
    return slug;
  }

  const listIssues = async (ctx: { sourceId: string; now: number; conn: ResolvedConnection }, org: string, query: string, period: string): Promise<Issue[]> => {
    const q = new URLSearchParams({ query, sort: 'date', limit: String(ISSUE_LIMIT), statsPeriod: period });
    const raw = await get(ctx, `/organizations/${org}/issues/?${q}`, {
      slug: 'SENTRY_LIST_AN_ORGANIZATIONS_ISSUES',
      args: { organization_id_or_slug: org, query, sort: 'date', limit: ISSUE_LIMIT, statsPeriod: period },
    });
    return listOf(raw).filter((i): i is Issue => !!i && typeof i === 'object' && typeof (i as Issue).id === 'string' && /^\d+$/.test((i as Issue).id));
  };

  const frameOf = (i: Issue): string[] => {
    const fn = i.metadata?.function ?? '';
    const file = i.metadata?.filename ?? '';
    return file ? [`at ${fn || i.culprit || '<anonymous>'} (${file})`] : [];
  };

  function describe(i: Issue): string[] {
    const release = i.lastRelease?.version ?? i.firstRelease?.version;
    const detail = [
      i.culprit ? `culprit: ${cap(i.culprit, FIELD_CHARS)}` : '',
      i.metadata?.filename ? `top frame: ${cap(i.metadata.function || '<anonymous>', 80)} in ${cap(i.metadata.filename, FIELD_CHARS)}` : '',
      `events: ${num(i.count)}, users: ${num(i.userCount)}, level: ${cap(i.level, 20) || 'error'}`,
      release ? `release: ${cap(release, 60)}` : '',
    ]
      .filter(Boolean)
      .join('; ');
    return [cap(i.title, TITLE_CHARS), redact(detail).slice(0, EXCERPT_CHARS)];
  }

  /** Events this hour against the issue's own mean over the 23 hours before it (Sentry's `stats` hourly buckets). */
  function hourly(i: Issue): { hourCount: number; baseline: number } | null {
    const buckets = i.stats?.['24h'];
    if (!Array.isArray(buckets) || buckets.length < 4) return null;
    const counts = buckets.map((b) => num(b?.[1]));
    const hourCount = counts[counts.length - 1]!;
    const prior = counts.slice(0, -1);
    return { hourCount, baseline: prior.reduce((a, b) => a + b, 0) / prior.length };
  }

  async function crashFree(ctx: { sourceId: string; now: number; conn: ResolvedConnection }, org: string): Promise<Signal | null> {
    if (ctx.conn.via !== 'secret') return null; // release health has no allowlisted Composio read
    let raw: unknown;
    try {
      raw = await get(ctx, `/organizations/${org}/sessions/?field=${encodeURIComponent('crash_free_rate(session)')}&statsPeriod=24h&interval=1h`, { slug: '', args: {} });
    } catch (err) {
      if (err instanceof SentryHttpError && err.status >= 400 && err.status < 500 && err.status !== 429) return null; // no release health
      throw err;
    }
    const series = (raw as { groups?: { series?: Record<string, (number | null)[]> }[] })?.groups?.[0]?.series?.['crash_free_rate(session)'];
    if (!Array.isArray(series)) return null;
    const vals = series.filter((v): v is number => typeof v === 'number');
    if (vals.length < 4) return null;
    const latest = vals[vals.length - 1]!;
    const prior = vals.slice(0, -1);
    const mean = prior.reduce((a, b) => a + b, 0) / prior.length;
    if (mean - latest < CRASH_FREE_DROP) return null;
    return {
      kind: 'crash-free-drop',
      signature: 'crash-free-rate',
      severity: 'high',
      count: 1,
      evidence: [`Crash-free sessions fell to ${(latest * 100).toFixed(2)}% from a ${(mean * 100).toFixed(2)}% average over the previous hours`],
    };
  }

  return {
    kind: 'sentry',
    minIntervalMs: MIN_INTERVAL_MS,
    defaultCadenceMs: MIN_INTERVAL_MS,
    external: true,

    async scan(ctx: ScanContext): Promise<ScanResult> {
      const conn = connect(ctx.source);
      if (!conn) throw new Error('Sentry is not connected');
      const c = { sourceId: ctx.source.id, now: ctx.now, conn };
      const cursor = readCursor(ctx.cursor);
      const org = await orgOf(c, cursor?.org);
      const issues = await listIssues(c, org, 'is:unresolved', '24h');

      const signals: Signal[] = [];
      const counts: Record<string, number> = {};
      let errorCount = 0;
      let maxId = cursor?.maxId ?? 0;
      for (const i of issues) {
        const id = Number(i.id);
        const total = num(i.count);
        counts[i.id] = total;
        const seenAt = Date.parse(i.firstSeen ?? '');
        const isNew = cursor ? id > cursor.maxId : Number.isFinite(seenAt) && ctx.now - seenAt <= NEW_LOOKBACK_MS;
        const before = cursor?.counts[i.id];
        const delta = before === undefined ? (isNew ? total : 0) : Math.max(0, total - before);
        errorCount += delta;
        maxId = Math.max(maxId, id);

        if (isNew) {
          const crash = i.isUnhandled === true || i.level === 'fatal';
          signals.push({
            kind: 'new-error-group',
            signature: signatureOf(cap(i.title, TITLE_CHARS), frameOf(i)),
            severity: crash || i.level === 'fatal' ? 'high' : 'medium',
            count: Math.max(1, delta),
            crash,
            evidence: describe(i),
          });
          continue;
        }
        const h = hourly(i);
        if (h && isSpike({ hourCount: h.hourCount, baseline: h.baseline, scanSample: delta })) {
          signals.push({
            kind: 'error-spike',
            signature: `issue: ${signatureOf(cap(i.title, TITLE_CHARS), frameOf(i))}`,
            severity: 'high',
            count: h.hourCount,
            evidence: [cap(i.title, TITLE_CHARS), `${h.hourCount} events this hour; this issue's 24 h hourly mean is ${h.baseline.toFixed(1)} (floor ${SPIKE_FLOOR}). ${describe(i)[1]}`.slice(0, EXCERPT_CHARS)],
          });
        }
      }
      const drop = await crashFree(c, org);
      if (drop) signals.push(drop);

      const next: Cursor = { org, maxId, counts };
      return { signals: signals.slice(0, MAX_SIGNALS), cursor: JSON.stringify(next), errorCount };
    },

    async query(q: AdapterQuery): Promise<string[]> {
      const conn = connect(q.source);
      if (!conn) throw new Error('Sentry is not connected');
      const c = { sourceId: q.source.id, now: q.now, conn };
      const org = await orgOf(c, readCursor(q.source.cursor)?.org);
      const text = (q.query ?? '').replace(/[\r\n]+/g, ' ').slice(0, 200);
      const period = q.sinceMinutes >= 60 * 24 ? `${Math.ceil(q.sinceMinutes / 1440)}d` : `${Math.max(1, Math.ceil(q.sinceMinutes / 60))}h`;
      const issues = await listIssues(c, org, `${text}`.trim(), period);
      const lines = issues.map((i) => {
        const [title, detail] = describe(i);
        return redact(`${i.shortId ?? i.id}: ${title} (${detail}; last seen ${cap(i.lastSeen, 30)})`).slice(0, EXCERPT_CHARS);
      });
      return lines.slice(0, q.limit);
    },
  };
}

export const adapter: SourceAdapter = createSentryAdapter();
