import { resolveConnection } from '../connect.ts';
import type { AdapterQuery, ScanContext, ScanResult, SourceAdapter } from './types.ts';
import { PAGE_LIMIT, analyse, createLogClient, filterLines, makeEvent, readCursor, sinceOf, timeOf, type LogEvent, type LogFetch } from './log-common.ts';

/**
 * Datadog (docs/plans/prod-watch.md §3), read-only, every 10 minutes: the Logs Search API (`POST /api/v2/logs/events/search`,
 * `status:error`, oldest first). Signals are the log adapters' shared ones (log-common.ts `analyse`): a new error group,
 * and a known group spiking ≥ 3× its own hourly mean.
 *
 * Credentials: an API key AND an application key (`resolveConnection(source).secret(...)`), sent as `DD-API-KEY` and
 * `DD-APPLICATION-KEY` headers, never in a URL, error, log or evidence. API keys only: there is no Composio path.
 * Site: an allow-list of Datadog API hosts, chosen by the source's evidence (`DD_SITE: datadoghq.eu`), default
 * `datadoghq.com`. A host never comes from log data, and an evidence site that is not on the list refuses the scan.
 *
 * NOT VERIFIED against a live account: the request and response shapes are from Datadog's public API reference.
 */

const API_KEY = 'prodwatch-datadog-api';
const APP_KEY = 'prodwatch-datadog-app';
const MIN_INTERVAL_MS = 10 * 60_000;

/** The Datadog sites we call: site name → API host. */
export const SITES: Readonly<Record<string, string>> = {
  'datadoghq.com': 'api.datadoghq.com',
  'datadoghq.eu': 'api.datadoghq.eu',
  'us3.datadoghq.com': 'api.us3.datadoghq.com',
  'us5.datadoghq.com': 'api.us5.datadoghq.com',
  'ddog-gov.com': 'api.ddog-gov.com',
};
const HOSTS: ReadonlySet<string> = new Set(Object.values(SITES));

/** The API host for a source: from its evidence (`site: <site>` / `DD_SITE: <site>`), else US1. A site not on the list throws. */
export function hostFor(evidence: readonly string[]): string {
  for (const line of evidence) {
    const m = /\b(?:DD_SITE|site)\s*[:=]\s*["']?([^\s"',;]+)/i.exec(line);
    if (!m) continue;
    const host = SITES[m[1]!.toLowerCase().replace(/^api\./, '')];
    if (!host) throw new Error(`Datadog site "${m[1]!.slice(0, 60)}" is not an allowed site (${Object.keys(SITES).join(', ')})`);
    return host;
  }
  return SITES['datadoghq.com']!;
}

export interface DatadogDeps {
  fetch?: LogFetch;
  connection?: typeof resolveConnection;
}

interface Hit {
  attributes?: { timestamp?: string; status?: string; service?: string; message?: string; attributes?: { error?: { kind?: string; message?: string; stack?: string } } };
}

export function createDatadogAdapter(deps: DatadogDeps = {}): SourceAdapter {
  const connect = deps.connection ?? resolveConnection;
  const client = createLogClient({ label: 'Datadog', fetch: deps.fetch, hosts: HOSTS });

  async function fetchEvents(source: ScanContext['source'], now: number, from: number, errorsOnly: boolean): Promise<LogEvent[]> {
    const host = hostFor(source.evidence);
    return client.call(
      { sourceId: source.id, now, conn: connect(source) },
      [API_KEY, APP_KEY],
      ([apiKey, appKey]) => ({
        url: `https://${host}/api/v2/logs/events/search`,
        method: 'POST',
        headers: { 'DD-API-KEY': apiKey!, 'DD-APPLICATION-KEY': appKey!, 'Content-Type': 'application/json', Accept: 'application/json' },
        body: JSON.stringify({
          filter: { query: errorsOnly ? 'status:error' : '*', from: new Date(from).toISOString(), to: new Date(now).toISOString() },
          sort: 'timestamp',
          page: { limit: PAGE_LIMIT },
        }),
      }),
      (json, clean) => {
        const data = (json as { data?: Hit[] })?.data;
        if (!Array.isArray(data)) return [];
        return data.flatMap((h) => {
          const a = h?.attributes;
          if (!a) return [];
          const err = a.attributes?.error;
          const message = err?.message ? `${err.kind ? `${err.kind}: ` : ''}${err.message}` : a.message;
          return [makeEvent(clean, { time: timeOf(a.timestamp), level: a.status, message, stack: err?.stack, service: a.service })];
        });
      },
    );
  }

  return {
    kind: 'datadog',
    minIntervalMs: MIN_INTERVAL_MS,
    defaultCadenceMs: MIN_INTERVAL_MS,
    external: true,

    async scan(ctx: ScanContext): Promise<ScanResult> {
      const cursor = readCursor(ctx.cursor);
      const events = await fetchEvents(ctx.source, ctx.now, sinceOf(cursor, ctx.now), true);
      return analyse(events, cursor, ctx.now);
    },

    async query(q: AdapterQuery): Promise<string[]> {
      const events = await fetchEvents(q.source, q.now, q.now - q.sinceMinutes * 60_000, false);
      return filterLines(events, q.query, q.limit);
    },
  };
}

export const adapter: SourceAdapter = createDatadogAdapter();
