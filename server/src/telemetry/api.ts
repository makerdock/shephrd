import type { Caller } from '../hierarchy/scope.ts';
import { readTelemetrySettings } from './settings.ts';
import { action, actions, parseSince, search, sessions, summary, timeline, TelemetryQueryError, type Scope } from './query.ts';
import { telemetryStore } from './store.ts';

/**
 * The six telemetry queries as the MCP tools expose them (`telemetry_sessions` … `telemetry_search`, via `POST
 * /api/mcp/telemetry/:op`). `telemetryScope` holds the caller to what hierarchy/scope.ts lets it read; args are loose JSON from a model,
 * so each is coerced here and a bad one is a 400, not a throw.
 */

export const TELEMETRY_OPS = ['sessions', 'timeline', 'actions', 'action', 'summary', 'search'] as const;
export type TelemetryOp = (typeof TELEMETRY_OPS)[number];

const text = (v: unknown): string | undefined => (typeof v === 'string' && v.trim() ? v.trim() : undefined);
const num = (v: unknown): number | undefined => (v === undefined || v === null || v === '' ? undefined : Number.isFinite(Number(v)) ? Number(v) : undefined);
const need = (v: unknown, name: string): string => {
  const t = text(v);
  if (!t) throw new TelemetryQueryError(400, `${name} is required`);
  return t;
};

/**
 * What `c` may read of the record, by the same rule as a live pane (`canRead`): the Workspace agent its whole Workspace, a
 * Project or Session agent its own work and its Workers', a Worker its own pane. Raw prompts and tool output are in there, and
 * a cloud box's agent asks through the same route.
 */
export function telemetryScope(c: Caller): Scope {
  if (c.level === 'workspace') return { workspace: c.workspace.id };
  if (c.level === 'worker') return { workspace: c.workspace.id, orchestrator: c.orchestrator.id, pane: c.paneId };
  return { workspace: c.workspace.id, orchestrator: c.orchestrator.id };
}

export function runTelemetryOp(op: string, a: Record<string, unknown>, scope: Scope): unknown {
  if (!readTelemetrySettings().enabled) throw new TelemetryQueryError(409, 'Telemetry capture is off (SHEPHRD_TELEMETRY=0 or enabled:false in telemetry.json); nothing is recorded or queryable.');
  const store = telemetryStore();
  switch (op) {
    case 'sessions':
      return { sessions: sessions(store, { ...scope, limit: num(a.limit), before: text(a.before) }) };
    case 'timeline':
      return timeline(store, need(a.session, 'session'), { ...scope, after: num(a.after), limit: num(a.limit) });
    case 'actions':
      return actions(store, {
        ...scope,
        session: text(a.session),
        tool: text(a.tool),
        search: text(a.search),
        errors: a.errors === true,
        since: parseSince(text(a.since)),
        after: num(a.after),
        limit: num(a.limit),
      });
    case 'action':
      return action(store, need(a.id, 'id'), { ...scope, input: a.input === true, output: a.output === true, outputLimit: num(a.outputLimit) });
    case 'summary':
      return summary(store, need(a.session, 'session'), scope);
    case 'search':
      return { hits: search(store, need(a.text, 'text'), { ...scope, limit: num(a.limit) }) };
    default:
      throw new TelemetryQueryError(404, `No telemetry query "${op}" (one of ${TELEMETRY_OPS.join(', ')}).`);
  }
}
