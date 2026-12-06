import { resolveConnection } from '../connect.ts';
import type { AdapterQuery, ScanContext, ScanResult, SourceAdapter } from './types.ts';
import { PAGE_LIMIT, analyse, createLogClient, filterLines, makeEvent, readCursor, sinceOf, timeOf, type LogEvent, type LogFetch } from './log-common.ts';

/**
 * Better Stack / Logtail (docs/plans/prod-watch.md §3), read-only, every 10 minutes: the Telemetry query API
 * (`GET https://telemetry.betterstack.com/api/v2/query/live-tail`, oldest first, `level:error`). Signals are the log
 * adapters' shared ones (log-common.ts `analyse`).
 *
 * Credentials: one API token (`prodwatch-betterstack`), an `Authorization` header only. One fixed host, no redirects.
 * Optional `source: <id>` in the source's evidence narrows the read to one Better Stack source. API key only: no Composio.
 *
 * NOT VERIFIED against a live account: the endpoint and response shape are from Better Stack's public docs, written from
 * memory of them. The adapter treats a response it can't read as no events, not as a failure.
 */

const TOKEN_ID = 'prodwatch-betterstack';
const HOST = 'telemetry.betterstack.com';
const MIN_INTERVAL_MS = 10 * 60_000;

export interface BetterStackDeps {
  fetch?: LogFetch;
  connection?: typeof resolveConnection;
}

interface Row {
  dt?: string;
  raw?: unknown;
  level?: unknown;
  message?: unknown;
}

const sourceIdOf = (evidence: readonly string[]): string | null => {
  for (const line of evidence) {
    const m = /\bsource(?:_id)?\s*[:=]\s*(\d{1,12})\b/i.exec(line);
    if (m) return m[1]!;
  }
  return null;
};

export function createBetterStackAdapter(deps: BetterStackDeps = {}): SourceAdapter {
  const connect = deps.connection ?? resolveConnection;
  const client = createLogClient({ label: 'Better Stack', fetch: deps.fetch, hosts: new Set([HOST]) });

  async function fetchEvents(source: ScanContext['source'], now: number, from: number, errorsOnly: boolean): Promise<LogEvent[]> {
    const sid = sourceIdOf(source.evidence);
    return client.call(
      { sourceId: source.id, now, conn: connect(source) },
      [TOKEN_ID],
      ([token]) => {
        const q = new URLSearchParams({ from: new Date(from).toISOString(), to: new Date(now).toISOString(), order: 'oldest_first', batch: String(PAGE_LIMIT) });
        if (errorsOnly) q.set('query', 'level:error');
        if (sid) q.set('source_ids', sid);
        return { url: `https://${HOST}/api/v2/query/live-tail?${q}`, method: 'GET', headers: { Authorization: `Bearer ${token}`, Accept: 'application/json' } };
      },
      (json, clean) => {
        const data = (json as { data?: Row[] })?.data;
        if (!Array.isArray(data)) return [];
        return data.flatMap((r) => {
          if (!r || typeof r !== 'object') return [];
          let body: Record<string, unknown> = r as Record<string, unknown>;
          if (typeof r.raw === 'string' && r.raw.trimStart().startsWith('{')) {
            try {
              body = { ...body, ...(JSON.parse(r.raw) as Record<string, unknown>) };
            } catch {
              body = { ...body, message: r.raw };
            }
          } else if (typeof r.raw === 'string') body = { ...body, message: r.raw };
          const err = body.error as { message?: unknown; stack?: unknown } | undefined;
          return [makeEvent(clean, { time: timeOf(r.dt ?? body.dt), level: body.level, message: err?.message ?? body.message, stack: err?.stack ?? body.stack, service: body.service })];
        });
      },
    );
  }

  return {
    kind: 'betterstack',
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

export const adapter: SourceAdapter = createBetterStackAdapter();
