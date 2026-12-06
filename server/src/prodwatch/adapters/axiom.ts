import { resolveConnection } from '../connect.ts';
import type { AdapterQuery, ScanContext, ScanResult, SourceAdapter } from './types.ts';
import { PAGE_LIMIT, analyse, createLogClient, filterLines, makeEvent, readCursor, sinceOf, timeOf, type LogEvent, type LogFetch } from './log-common.ts';

/**
 * Axiom (docs/plans/prod-watch.md §3), read-only, every 10 minutes: the APL query API
 * (`POST /v1/datasets/_apl?format=legacy`), error-level rows of one dataset, oldest first. Signals are the log adapters'
 * shared ones (log-common.ts `analyse`).
 *
 * Credentials: one API token (`prodwatch-axiom`), an `Authorization` header only. Hosts: `api.axiom.co`, or
 * `api.eu.axiom.co` when the evidence says `region: eu`; nothing else is called. The dataset comes from the source's
 * evidence (`dataset: <name>`, names only, checked against `[A-Za-z0-9._-]`) and is the only text put into the APL;
 * a session's text filter is applied here, after the read, never inside the query. API key only: no Composio.
 *
 * NOT VERIFIED against a live account: the request and legacy response shape are from Axiom's public docs. Datasets
 * whose level field is not `level` or `severity` will show no errors.
 */

const TOKEN_ID = 'prodwatch-axiom';
const MIN_INTERVAL_MS = 10 * 60_000;
const HOSTS: ReadonlySet<string> = new Set(['api.axiom.co', 'api.eu.axiom.co']);
const DATASET = /^[A-Za-z0-9._-]{1,128}$/;

/** The dataset and API host for a source's evidence. Throws when the dataset is unknown or not a plain name. */
export function targetFor(evidence: readonly string[]): { dataset: string; host: string } {
  let dataset: string | null = null;
  let host = 'api.axiom.co';
  for (const line of evidence) {
    const d = /\b(?:AXIOM_DATASET|dataset)\s*[:=]\s*["']?([^\s"',;]+)/i.exec(line);
    if (d && !dataset) dataset = d[1]!;
    const r = /\bregion\s*[:=]\s*["']?([a-z0-9-]+)/i.exec(line);
    if (r) {
      if (r[1]!.toLowerCase() === 'eu') host = 'api.eu.axiom.co';
      else if (!['us', 'us-east-1'].includes(r[1]!.toLowerCase())) throw new Error(`Axiom region "${r[1]!.slice(0, 30)}" is not an allowed region (us, eu)`);
    }
  }
  if (!dataset) throw new Error('Axiom dataset unknown: add "dataset: <name>" to the source\'s evidence');
  if (!DATASET.test(dataset)) throw new Error('Axiom dataset name is not a plain name');
  return { dataset, host };
}

export interface AxiomDeps {
  fetch?: LogFetch;
  connection?: typeof resolveConnection;
}

interface Match {
  _time?: string;
  data?: Record<string, unknown>;
}

export function createAxiomAdapter(deps: AxiomDeps = {}): SourceAdapter {
  const connect = deps.connection ?? resolveConnection;
  const client = createLogClient({ label: 'Axiom', fetch: deps.fetch, hosts: HOSTS });

  async function fetchEvents(source: ScanContext['source'], now: number, from: number, errorsOnly: boolean): Promise<LogEvent[]> {
    const { dataset, host } = targetFor(source.evidence);
    const where = errorsOnly ? ` | where tolower(tostring(['level'])) in ('error','fatal','critical') or tolower(tostring(['severity'])) in ('error','fatal','critical')` : '';
    return client.call(
      { sourceId: source.id, now, conn: connect(source) },
      [TOKEN_ID],
      ([token]) => ({
        url: `https://${host}/v1/datasets/_apl?format=legacy`,
        method: 'POST',
        headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json', Accept: 'application/json' },
        body: JSON.stringify({ apl: `['${dataset}']${where} | sort by _time asc | take ${PAGE_LIMIT}`, startTime: new Date(from).toISOString(), endTime: new Date(now).toISOString() }),
      }),
      (json, clean) => {
        const matches = (json as { matches?: Match[] })?.matches;
        if (!Array.isArray(matches)) return [];
        return matches.flatMap((m) => {
          const d = m?.data;
          if (!d || typeof d !== 'object') return [];
          const err = d.error as { message?: unknown; stack?: unknown } | undefined;
          return [makeEvent(clean, { time: timeOf(m._time ?? d._time), level: d.level ?? d.severity, message: err?.message ?? d.message, stack: err?.stack ?? d.stack, service: d.service })];
        });
      },
    );
  }

  return {
    kind: 'axiom',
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

export const adapter: SourceAdapter = createAxiomAdapter();
