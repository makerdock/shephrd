import { SPIKE_FLOOR, isSpike } from '../baseline.ts';
import { allowHost, callJson, cleanText, createGuard, type KitFetch } from '../adapter-kit.ts';
import { resolveConnection, type ResolvedConnection } from '../connect.ts';
import { signatureOf } from '../fingerprint.ts';
import type { AdapterQuery, ScanContext, ScanResult, Signal, SourceAdapter } from './types.ts';

/**
 * Supabase (docs/plans/prod-watch.md §3), read-only, every 15 minutes, through the Management API's project logs
 * endpoint (`GET /v1/projects/{ref}/analytics/endpoints/logs.all?sql=…`) with the account's access token. Three streams:
 * API gateway 5xx (`edge_logs`), Postgres ERROR/FATAL/PANIC (`postgres_logs`), Edge Function errors (`function_logs`).
 * Signals:
 * - a new error group (a stream + normalised signature the cursor has not seen): `new-error-group`; a Postgres FATAL/PANIC
 *   is a `crash` group (let through the 24 h learning window);
 * - a stream whose events this hour are ≥ 3× its own hourly mean over the cursor's last 24 h (`isSpike`, same floor and
 *   sample rule as baseline.ts); the scanner also gets `errorCount` for its own hourly baseline.
 *
 * Connection. Access token (`resolveConnection(source).secret('prodwatch-supabase')`), fixed host `api.supabase.com`
 * (`allowHost`, no redirects, a host is never read from data), `Authorization` header only. The project ref comes from the
 * source's evidence (`<ref>.supabase.co`, `project_ref …`), else the token's only project; several projects and no ref is
 * an error, not a guess. The SQL is a constant: no text from a caller or from the provider ever reaches it.
 *
 * Everything from Supabase (log lines, paths, error text) is untrusted: `cleanText` strips the token, secrets, emails and
 * IP addresses, backticks and newlines, and caps it; the pipeline fences it as data before a model sees it.
 */

const HOST = 'api.supabase.com';
const TOKEN_ID = 'prodwatch-supabase';

/**
 * NOT VERIFIED: the repo's composio code has no Supabase tool slugs, so none are guessed. While this is false (and there are
 * no slugs to call either way) a Composio-connected Supabase source goes to `error` with a clear message and calls nothing:
 * connect Supabase with an access token. Add slugs, check them against COMPOSIO_SEARCH_TOOLS, then flip this.
 */
export const COMPOSIO_SLUGS_VERIFIED = false;

export const CALLS_PER_DAY = 400;
const MIN_INTERVAL_MS = 15 * 60_000;
const FIRST_LOOKBACK_MS = 60 * 60_000;
const MAX_WINDOW_MS = 24 * 3_600_000;
const HOUR_MS = 3_600_000;
const SPIKE_MIN_AGE_MS = 3 * HOUR_MS;
const ROW_LIMIT = 200;
const MSG_CHARS = 300;
const EXCERPT_CHARS = 400;
const MAX_EXCERPTS = 3;
const MAX_GROUPS = 300;
const MAX_SIGNALS = 20;

type StreamId = 'api' | 'postgres' | 'function';
const STREAMS: readonly StreamId[] = ['api', 'postgres', 'function'];

const SQL: Record<StreamId, string> = {
  api: `select timestamp, event_message, r.method as method, r.path as path, resp.status_code as status_code from edge_logs as t cross join unnest(t.metadata) as m cross join unnest(m.request) as r cross join unnest(m.response) as resp where resp.status_code >= 500 order by timestamp desc limit ${ROW_LIMIT}`,
  postgres: `select timestamp, event_message, parsed.error_severity as error_severity from postgres_logs as t cross join unnest(t.metadata) as m cross join unnest(m.parsed) as parsed where parsed.error_severity in ('ERROR', 'FATAL', 'PANIC') order by timestamp desc limit ${ROW_LIMIT}`,
  function: `select timestamp, event_message, m.level as level, m.function_id as function_id from function_logs as t cross join unnest(t.metadata) as m where m.level = 'error' order by timestamp desc limit ${ROW_LIMIT}`,
};

const LABEL: Record<StreamId, string> = { api: 'API 5xx', postgres: 'Postgres error', function: 'Edge Function error' };

export interface SupabaseDeps {
  fetch?: KitFetch;
  connection?: typeof resolveConnection;
  /** Tests only: pretend the Composio slugs are verified. */
  composioVerified?: boolean;
}

interface Cursor {
  ref: string;
  /** When the first scan ran. */
  started: number;
  /** Newest log time handled per stream (ms). */
  since: Partial<Record<StreamId, number>>;
  /** Normalised signatures already seen, newest last. */
  groups: string[];
  /** Events per epoch hour per stream, the last 24 h. */
  hours: Partial<Record<StreamId, Record<string, number>>>;
}

interface Row {
  at: number;
  stream: StreamId;
  message: string;
  severity: string;
}

const hourOf = (t: number) => Math.floor(t / HOUR_MS);

function readCursor(raw: string | null): Cursor | null {
  if (!raw) return null;
  try {
    const c = JSON.parse(raw) as Partial<Cursor>;
    if (typeof c.ref === 'string' && typeof c.started === 'number' && c.since && Array.isArray(c.groups) && c.hours) return c as Cursor;
  } catch {
    /* an unreadable cursor is a first scan */
  }
  return null;
}

/** The log time of a row in ms: Supabase sends microseconds since the epoch; accept ms and ISO too. */
function timeOf(v: unknown): number {
  if (typeof v === 'number' && Number.isFinite(v)) return v > 1e14 ? Math.floor(v / 1000) : v;
  if (typeof v === 'string') {
    const n = Number(v);
    if (Number.isFinite(n) && v.trim() !== '') return timeOf(n);
    const t = Date.parse(v);
    if (Number.isFinite(t)) return t;
  }
  return NaN;
}

const str = (v: unknown) => (typeof v === 'string' ? v : typeof v === 'number' ? String(v) : '');

export function refFromEvidence(evidence: readonly string[]): string | null {
  for (const e of evidence) {
    const m = /\b([a-z]{20})\.supabase\.(?:co|in|net)\b/.exec(e) ?? /project[_ -]?ref\W{0,4}([a-z]{20})\b/i.exec(e);
    if (m) return m[1]!.toLowerCase();
  }
  return null;
}

export function createSupabaseAdapter(deps: SupabaseDeps = {}): SourceAdapter {
  const doFetch: KitFetch = deps.fetch ?? ((url, init) => fetch(url, init) as ReturnType<KitFetch>);
  const connect = deps.connection ?? resolveConnection;
  const guard = createGuard({ name: 'Supabase', minIntervalMs: MIN_INTERVAL_MS, callsPerDay: CALLS_PER_DAY });

  function open(source: ScanContext['source']): { token: string } {
    const conn: ResolvedConnection | null = connect(source);
    if (!conn) throw new Error('Supabase is not connected');
    if (conn.via === 'composio') {
      if (!(deps.composioVerified ?? COMPOSIO_SLUGS_VERIFIED)) throw new Error('Supabase through Composio is not verified yet (no tool slugs were checked against Composio): connect Supabase with an access token');
      throw new Error('Supabase through Composio has no tool slugs: connect Supabase with an access token');
    }
    if (conn.via !== 'secret') throw new Error('Supabase needs an access token');
    const token = conn.secret(TOKEN_ID);
    if (!token) throw new Error('SUPABASE_ACCESS_TOKEN is not set');
    return { token };
  }

  const get = (token: string, sourceId: string, now: number, path: string) =>
    callJson(doFetch, guard, { name: 'Supabase', host: HOST, sourceId, now, url: `https://${HOST}${path}`, headers: { Authorization: `Bearer ${token}` }, secret: token });

  async function refOf(token: string, sourceId: string, now: number, evidence: readonly string[], known: string | undefined): Promise<string> {
    if (known) return known;
    const fromEvidence = refFromEvidence(evidence);
    if (fromEvidence) return fromEvidence;
    const projects = (await get(token, sourceId, now, '/v1/projects')) as { id?: string; ref?: string }[];
    const refs = (Array.isArray(projects) ? projects : []).map((p) => p?.ref ?? p?.id).filter((r): r is string => typeof r === 'string' && /^[a-z]{20}$/.test(r));
    if (refs.length === 1) return refs[0]!;
    throw new Error(refs.length ? 'The Supabase token sees several projects and none is named in the source: add the project ref to the source' : 'The Supabase token can see no project');
  }

  async function rows(token: string, sourceId: string, now: number, ref: string, stream: StreamId, from: number): Promise<Row[]> {
    allowHost(`https://${HOST}/v1/projects/${ref}`, HOST);
    const start = Math.max(from, now - MAX_WINDOW_MS);
    const q = new URLSearchParams({ sql: SQL[stream], iso_timestamp_start: new Date(start).toISOString(), iso_timestamp_end: new Date(now).toISOString() });
    const body = (await get(token, sourceId, now, `/v1/projects/${ref}/analytics/endpoints/logs.all?${q}`)) as { result?: unknown; error?: unknown };
    if (body?.error) throw new Error(cleanText(`Supabase logs query failed: ${typeof body.error === 'string' ? body.error : JSON.stringify(body.error)}`, 200, [token]));
    const list = Array.isArray(body?.result) ? (body.result as Record<string, unknown>[]) : [];
    const out: Row[] = [];
    for (const r of list) {
      const at = timeOf(r?.timestamp);
      if (!Number.isFinite(at)) continue;
      let message: string;
      let severity = 'error';
      if (stream === 'api') {
        const path = str(r.path).split('?')[0]!;
        message = `${str(r.method) || 'GET'} ${path} -> ${str(r.status_code) || '5xx'}`;
      } else if (stream === 'postgres') {
        severity = str(r.error_severity).toLowerCase() || 'error';
        message = str(r.event_message);
      } else {
        message = str(r.event_message);
      }
      out.push({ at, stream, severity, message: cleanText(message, MSG_CHARS, [token]) });
    }
    return out;
  }

  return {
    kind: 'supabase',
    minIntervalMs: MIN_INTERVAL_MS,
    defaultCadenceMs: MIN_INTERVAL_MS,
    external: true,

    async scan(ctx: ScanContext): Promise<ScanResult> {
      const { token } = open(ctx.source);
      const id = ctx.source.id;
      const prior = readCursor(ctx.cursor);
      const ref = await refOf(token, id, ctx.now, ctx.source.evidence, prior?.ref);
      const learn = !prior;
      const cur: Cursor = prior ?? { ref, started: ctx.now, since: {}, groups: [], hours: {} };
      const known = new Set(cur.groups);
      const signals: Signal[] = [];
      let errorCount = 0;
      const nowHour = hourOf(ctx.now);

      for (const stream of STREAMS) {
        const since = cur.since[stream] ?? ctx.now - FIRST_LOOKBACK_MS;
        const fresh = (await rows(token, id, ctx.now, ref, stream, since)).filter((r) => r.at > since);
        if (!fresh.length) continue;
        cur.since[stream] = Math.max(since, ...fresh.map((r) => r.at));
        errorCount += fresh.length;

        const bySig = new Map<string, { sig: string; rows: Row[] }>();
        for (const r of fresh) {
          const sig = `${stream}: ${signatureOf(r.message)}`;
          const g = bySig.get(sig);
          if (g) g.rows.push(r);
          else bySig.set(sig, { sig, rows: [r] });
        }
        for (const { sig, rows: rs } of bySig.values()) {
          if (known.has(sig)) continue;
          known.add(sig);
          cur.groups.push(sig);
          if (learn) continue; // the first scan only learns what is already there
          const crash = rs.some((r) => r.severity === 'fatal' || r.severity === 'panic');
          signals.push({
            kind: 'new-error-group',
            signature: sig,
            severity: crash ? 'high' : 'medium',
            count: rs.length,
            crash,
            evidence: [...new Set(rs.map((r) => `${LABEL[stream]}: ${r.message}`.slice(0, EXCERPT_CHARS)))].slice(0, MAX_EXCERPTS),
          });
        }

        const buckets = (cur.hours[stream] ??= {});
        buckets[nowHour] = (buckets[nowHour] ?? 0) + fresh.length;
        for (const k of Object.keys(buckets)) if (Number(k) < nowHour - 24) delete buckets[k];
        const hourCount = buckets[nowHour]!;
        const others = Object.entries(buckets).filter(([k]) => Number(k) !== nowHour).reduce((a, [, n]) => a + n, 0);
        const baseline = others / 23;
        if (!learn && ctx.now - cur.started >= SPIKE_MIN_AGE_MS && isSpike({ hourCount, baseline, scanSample: fresh.length })) {
          signals.push({
            kind: 'error-spike',
            signature: `${stream} error rate`,
            severity: 'high',
            count: hourCount,
            evidence: [`${LABEL[stream]}: ${hourCount} events this hour; this stream's hourly mean over the last 24 h is ${baseline.toFixed(1)} (floor ${SPIKE_FLOOR})`, fresh[0]!.message.slice(0, EXCERPT_CHARS)],
          });
        }
      }
      if (learn) for (const stream of STREAMS) cur.since[stream] ??= ctx.now;
      if (cur.groups.length > MAX_GROUPS) cur.groups.splice(0, cur.groups.length - MAX_GROUPS);
      return { signals: signals.slice(0, MAX_SIGNALS), cursor: JSON.stringify(cur), errorCount };
    },

    async query(q: AdapterQuery): Promise<string[]> {
      const { token } = open(q.source);
      const id = q.source.id;
      const ref = await refOf(token, id, q.now, q.source.evidence, readCursor(q.source.cursor)?.ref);
      const from = q.now - Math.min(Math.max(q.sinceMinutes, 1), 1440) * 60_000;
      const needle = (q.query ?? '').replace(/[\r\n]+/g, ' ').slice(0, 200).toLowerCase();
      const all: Row[] = [];
      for (const stream of STREAMS) all.push(...(await rows(token, id, q.now, ref, stream, from)).filter((r) => r.at >= from));
      all.sort((a, b) => b.at - a.at);
      const lines = all.map((r) => cleanText(`${new Date(r.at).toISOString()} [${r.stream}] ${r.message}`, EXCERPT_CHARS, [token])).filter((l) => !needle || l.toLowerCase().includes(needle));
      return lines.slice(0, q.limit);
    },
  };
}

export const adapter: SourceAdapter = createSupabaseAdapter();
