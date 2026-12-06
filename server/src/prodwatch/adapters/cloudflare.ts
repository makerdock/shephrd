import { SPIKE_FLOOR, isSpike } from '../baseline.ts';
import { callJson, cleanText, createGuard, type KitFetch } from '../adapter-kit.ts';
import { resolveConnection } from '../connect.ts';
import { signatureOf } from '../fingerprint.ts';
import type { AdapterQuery, ScanContext, ScanResult, Signal, SourceAdapter } from './types.ts';

/**
 * Cloudflare (docs/plans/prod-watch.md §3), read-only, every 15 minutes, through the GraphQL Analytics API (one POST per
 * scan; a query, never a mutation) and the REST account/zone lists (once, to find the account) with an API token scoped
 * read-only (Account Analytics: Read, Zone Analytics: Read). Signals:
 * - a new error group: a Worker script + invocation status that errored (`Worker api: scriptThrewException`), or an edge
 *   HTTP 5xx status (`edge HTTP 502`), not seen before in the cursor: `new-error-group`;
 * - a Workers-errors or edge-5xx spike: events this hour ≥ 3× the mean of the other hours of the 24 h the API returns
 *   (`isSpike`, the same floor and sample rule as baseline.ts), `error-spike`; the evidence gives the 5xx rate;
 * - `errorCount` = new errors since the last scan, for the scanner's own hourly baseline.
 * The API returns hourly aggregates, so the cursor keeps the count last seen per (group, hour) and a rescan of the same
 * hours changes nothing.
 *
 * Connection. API token only (`resolveConnection(source).secret('prodwatch-cloudflare')`), fixed host `api.cloudflare.com`
 * (`allowHost`, no redirects, a host is never read from data), `Authorization` header only. Account and zone ids come from
 * 32-hex ids in the source's evidence, checked against what the token can see; else the token's only account and its zones
 * (up to 5). Several accounts and none named is an error, not a guess.
 *
 * Script names and statuses are the user's own text but still untrusted: `cleanText` strips the token, secrets, emails and
 * IP addresses, backticks and newlines, and caps them.
 */

const HOST = 'api.cloudflare.com';
const TOKEN_ID = 'prodwatch-cloudflare';

/**
 * NOT VERIFIED, and not offered: the repo's composio code has no Cloudflare toolkit (connect.ts KINDS lists none), so no
 * slug is guessed. A Composio-connected Cloudflare source goes to `error` and calls nothing; connect it with an API token.
 */
export const COMPOSIO_SLUGS_VERIFIED = false;

export const CALLS_PER_DAY = 300;
const MIN_INTERVAL_MS = 15 * 60_000;
const HOUR_MS = 3_600_000;
const WINDOW_MS = 24 * HOUR_MS;
const MAX_ZONES = 5;
const NAME_CHARS = 80;
const EXCERPT_CHARS = 400;
const MAX_GROUPS = 300;
const MAX_SIGNALS = 20;

const QUERY = `query ($acct: String!, $zones: [String!], $from: Time!, $to: Time!) {
  viewer {
    accounts(filter: { accountTag: $acct }) {
      workers: workersInvocationsAdaptive(limit: 500, filter: { datetime_geq: $from, datetime_leq: $to, status_neq: "success" }) {
        sum { requests errors }
        dimensions { scriptName status datetimeHour }
      }
    }
    zones(filter: { zoneTag_in: $zones }) {
      total: httpRequestsAdaptiveGroups(limit: 100, filter: { datetime_geq: $from, datetime_leq: $to }) {
        count
        dimensions { datetimeHour }
      }
      errors: httpRequestsAdaptiveGroups(limit: 500, filter: { datetime_geq: $from, datetime_leq: $to, edgeResponseStatus_geq: 500 }) {
        count
        dimensions { datetimeHour edgeResponseStatus }
      }
    }
  }
}`;

export interface CloudflareDeps {
  fetch?: KitFetch;
  connection?: typeof resolveConnection;
  /** Tests only: pretend the Composio path is verified. */
  composioVerified?: boolean;
}

interface Cursor {
  account: string;
  zones: string[];
  /** Normalised signatures already seen, newest last. */
  groups: string[];
  /** Count last seen per `kind|signature|epochHour`. */
  counts: Record<string, number>;
}

/** One hourly aggregate: a group (signature) with its count in an hour. */
interface Cell {
  kind: 'worker' | 'edge';
  signature: string;
  hour: number;
  count: number;
  /** Worker status or edge HTTP status, for the evidence. */
  detail: string;
}

const ID = /^[0-9a-f]{32}$/;
const hourOf = (t: number) => Math.floor(t / HOUR_MS);
const num = (v: unknown) => {
  const n = Number(v);
  return Number.isFinite(n) ? n : 0;
};

function readCursor(raw: string | null): Cursor | null {
  if (!raw) return null;
  try {
    const c = JSON.parse(raw) as Partial<Cursor>;
    if (typeof c.account === 'string' && ID.test(c.account) && Array.isArray(c.zones) && Array.isArray(c.groups) && c.counts && typeof c.counts === 'object') return c as Cursor;
  } catch {
    /* an unreadable cursor is a first scan */
  }
  return null;
}

export function idsFromEvidence(evidence: readonly string[]): string[] {
  const out = new Set<string>();
  for (const e of evidence) for (const m of e.matchAll(/(?<![0-9a-fA-F])[0-9a-f]{32}(?![0-9a-fA-F])/g)) out.add(m[0]);
  return [...out];
}

export function createCloudflareAdapter(deps: CloudflareDeps = {}): SourceAdapter {
  const doFetch: KitFetch = deps.fetch ?? ((url, init) => fetch(url, init) as ReturnType<KitFetch>);
  const connect = deps.connection ?? resolveConnection;
  const guard = createGuard({ name: 'Cloudflare', minIntervalMs: MIN_INTERVAL_MS, callsPerDay: CALLS_PER_DAY });

  function token(source: ScanContext['source']): string {
    const conn = connect(source);
    if (!conn) throw new Error('Cloudflare is not connected');
    if (conn.via === 'composio') {
      if (!(deps.composioVerified ?? COMPOSIO_SLUGS_VERIFIED)) throw new Error('Cloudflare through Composio is not verified yet (the repo has no Cloudflare toolkit): connect Cloudflare with an API token');
      throw new Error('Cloudflare through Composio has no tool slugs: connect Cloudflare with an API token');
    }
    if (conn.via !== 'secret') throw new Error('Cloudflare needs an API token');
    const t = conn.secret(TOKEN_ID);
    if (!t) throw new Error('CLOUDFLARE_API_TOKEN is not set');
    return t;
  }

  const auth = (t: string) => ({ Authorization: `Bearer ${t}` });
  const call = (t: string, sourceId: string, now: number, path: string, body?: unknown) =>
    callJson(doFetch, guard, { name: 'Cloudflare', host: HOST, sourceId, now, url: `https://${HOST}/client/v4${path}`, method: body === undefined ? 'GET' : 'POST', headers: auth(t), body, secret: t });

  const idsOf = (raw: unknown): string[] => {
    const list = (raw as { result?: unknown })?.result;
    return (Array.isArray(list) ? list : []).map((x) => (x as { id?: unknown })?.id).filter((i): i is string => typeof i === 'string' && ID.test(i));
  };

  async function resolveTargets(t: string, source: ScanContext['source'], now: number, known: Cursor | null): Promise<{ account: string; zones: string[] }> {
    if (known) return { account: known.account, zones: known.zones };
    const ev = idsFromEvidence(source.evidence);
    const accounts = idsOf(await call(t, source.id, now, '/accounts?per_page=50'));
    const named = accounts.filter((a) => ev.includes(a));
    const account = named.length === 1 ? named[0]! : accounts.length === 1 ? accounts[0]! : null;
    if (!account) throw new Error(accounts.length ? 'The Cloudflare token sees several accounts and none is named in the source: add the account id to the source' : 'The Cloudflare token can see no account');
    const zones = idsOf(await call(t, source.id, now, `/zones?account.id=${account}&per_page=50`));
    const picked = zones.filter((z) => ev.includes(z));
    return { account, zones: (picked.length ? picked : zones).slice(0, MAX_ZONES) };
  }

  /** The workers + zone aggregates for the window, flattened to cells and the two hourly series. */
  async function fetchCells(t: string, source: ScanContext['source'], now: number, account: string, zones: string[], from: number) {
    const raw = (await call(t, source.id, now, '/graphql', {
      query: QUERY,
      variables: { acct: account, zones, from: new Date(from).toISOString(), to: new Date(now).toISOString() },
    })) as { data?: { viewer?: { accounts?: { workers?: unknown }[]; zones?: { total?: unknown; errors?: unknown }[] } }; errors?: { message?: unknown }[] | null };
    if (Array.isArray(raw?.errors) && raw.errors.length) throw new Error(cleanText(`Cloudflare analytics query failed: ${String(raw.errors[0]?.message ?? 'unknown error')}`, 200, [t]));
    const viewer = raw?.data?.viewer;
    const cells: Cell[] = [];
    const arr = (v: unknown): Record<string, any>[] => (Array.isArray(v) ? (v as Record<string, any>[]) : []);

    for (const w of arr(viewer?.accounts?.[0]?.workers)) {
      const at = Date.parse(String(w?.dimensions?.datetimeHour ?? ''));
      if (!Number.isFinite(at)) continue;
      const script = cleanText(w.dimensions?.scriptName, NAME_CHARS, [t]) || 'unknown';
      const status = cleanText(w.dimensions?.status, 40, [t]) || 'error';
      const count = num(w.sum?.errors) || num(w.sum?.requests);
      if (count > 0) cells.push({ kind: 'worker', signature: signatureOf(`Worker ${script}: ${status}`), hour: hourOf(at), count, detail: `${script} ${status}` });
    }
    const totals = new Map<number, number>();
    const edge = new Map<string, Cell>();
    for (const z of arr(viewer?.zones)) {
      for (const r of arr(z.total)) {
        const at = Date.parse(String(r?.dimensions?.datetimeHour ?? ''));
        if (Number.isFinite(at)) totals.set(hourOf(at), (totals.get(hourOf(at)) ?? 0) + num(r.count));
      }
      for (const r of arr(z.errors)) {
        const at = Date.parse(String(r?.dimensions?.datetimeHour ?? ''));
        const status = num(r?.dimensions?.edgeResponseStatus);
        if (!Number.isFinite(at) || status < 500 || status > 599 || num(r.count) <= 0) continue;
        const key = `${status}|${hourOf(at)}`;
        const prev = edge.get(key);
        if (prev) prev.count += num(r.count);
        else edge.set(key, { kind: 'edge', signature: `edge HTTP ${status}`, hour: hourOf(at), count: num(r.count), detail: `HTTP ${status}` });
      }
    }
    cells.push(...edge.values());
    return { cells, totals };
  }

  return {
    kind: 'cloudflare',
    minIntervalMs: MIN_INTERVAL_MS,
    defaultCadenceMs: MIN_INTERVAL_MS,
    external: true,

    async scan(ctx: ScanContext): Promise<ScanResult> {
      const t = token(ctx.source);
      const prior = readCursor(ctx.cursor);
      const { account, zones } = await resolveTargets(t, ctx.source, ctx.now, prior);
      const learn = !prior;
      const cur: Cursor = prior ?? { account, zones, groups: [], counts: {} };
      const known = new Set(cur.groups);
      const nowHour = hourOf(ctx.now);
      const { cells, totals } = await fetchCells(t, ctx.source, ctx.now, account, zones, ctx.now - WINDOW_MS);

      const signals: Signal[] = [];
      let errorCount = 0;
      const delta = new Map<string, number>(); // new errors per group this scan
      const series: Record<'worker' | 'edge', Map<number, number>> = { worker: new Map(), edge: new Map() };
      const currentDelta = { worker: 0, edge: 0 };
      const next: Record<string, number> = {};
      for (const c of cells) {
        const key = `${c.kind}|${c.signature}|${c.hour}`;
        const before = cur.counts[key] ?? 0;
        const d = Math.max(0, c.count - before);
        next[key] = c.count;
        errorCount += d;
        delta.set(c.signature, (delta.get(c.signature) ?? 0) + d);
        series[c.kind].set(c.hour, (series[c.kind].get(c.hour) ?? 0) + c.count);
        if (c.hour === nowHour) currentDelta[c.kind] += d;
      }
      cur.counts = next; // hours that fell out of the window are dropped with it

      for (const c of cells) {
        if (known.has(c.signature)) continue;
        known.add(c.signature);
        cur.groups.push(c.signature);
        if (learn) continue; // the first scan only learns what is already there
        const total = delta.get(c.signature) ?? c.count;
        signals.push({
          kind: 'new-error-group',
          signature: c.signature,
          severity: c.kind === 'edge' ? 'high' : 'medium',
          count: Math.max(1, total),
          evidence: [`${c.kind === 'edge' ? 'Edge 5xx' : 'Worker errors'}: ${c.detail}, ${c.count} in the hour of ${new Date(c.hour * HOUR_MS).toISOString().slice(0, 13)}:00Z`.slice(0, EXCERPT_CHARS)],
        });
      }

      for (const kind of ['edge', 'worker'] as const) {
        const hours = series[kind];
        const hourCount = hours.get(nowHour) ?? 0;
        const others = [...hours].filter(([h]) => h !== nowHour).reduce((a, [, n]) => a + n, 0);
        const baseline = others / 23;
        if (!isSpike({ hourCount, baseline, scanSample: currentDelta[kind] })) continue;
        const total = totals.get(nowHour) ?? 0;
        const rate = kind === 'edge' && total > 0 ? `, ${((hourCount / total) * 100).toFixed(1)}% of ${total} requests` : '';
        signals.push({
          kind: 'error-spike',
          signature: kind === 'edge' ? 'edge 5xx rate' : 'workers error rate',
          severity: 'high',
          count: hourCount,
          evidence: [`${kind === 'edge' ? 'Edge 5xx' : 'Workers errors'}: ${hourCount} this hour${rate}; the mean of the other hours in the last 24 h is ${baseline.toFixed(1)} (floor ${SPIKE_FLOOR})`],
        });
      }
      if (cur.groups.length > MAX_GROUPS) cur.groups.splice(0, cur.groups.length - MAX_GROUPS);
      return { signals: signals.slice(0, MAX_SIGNALS), cursor: JSON.stringify(cur), errorCount };
    },

    async query(q: AdapterQuery): Promise<string[]> {
      const t = token(q.source);
      const { account, zones } = await resolveTargets(t, q.source, q.now, readCursor(q.source.cursor));
      const span = Math.min(Math.max(q.sinceMinutes, 1), 1440) * 60_000;
      const { cells } = await fetchCells(t, q.source, q.now, account, zones, q.now - span);
      const needle = (q.query ?? '').replace(/[\r\n]+/g, ' ').slice(0, 200).toLowerCase();
      const lines = cells
        .sort((a, b) => b.hour - a.hour)
        .map((c) => cleanText(`${new Date(c.hour * HOUR_MS).toISOString().slice(0, 13)}:00Z ${c.kind === 'edge' ? 'edge' : 'worker'} ${c.detail}: ${c.count} errors`, EXCERPT_CHARS, [t]))
        .filter((l) => !needle || l.toLowerCase().includes(needle));
      return lines.slice(0, q.limit);
    },
  };
}

export const adapter: SourceAdapter = createCloudflareAdapter();
