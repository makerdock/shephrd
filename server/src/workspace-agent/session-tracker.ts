import type { AgentSessionRow, AgentSessionState, ClosedSession, Orchestrator, RequestRecord } from '@shephrd/shared';
import { listClosedAll, reopenedTabIds } from './archive.ts';
import { listRequests } from './ledger.ts';

/**
 * The Workspace agent's Session tracker: one row per Session it started, from records that already exist (no table).
 *
 * - a **live** tab with `session` set (the Workspace agent spawned it) gives running / blocked / done;
 * - a **closed** Session (`closed_sessions`, archived ones too) gives done or closed;
 * - a Session only the **request ledger** knows (no tab: a queued cloud spawn, or one that never started) is queued,
 *   or closed once it is `NO_TAB_MS` old, or done when its request is.
 *
 * Nothing hides: closed and archived rows stay. Done and closed rows are drawn struck out by the apps.
 */

/** A ledger-only Session older than this with no tab is not coming (a failed start): closed. */
export const NO_TAB_MS = 10 * 60_000;
/** What the Workspace state carries (`Workspace.agentSessions`); the route has every row. */
export const STATE_ROWS = 100;
/** How many ledger requests the tracker reads. Requests with Sessions only, so this is far past any list in practice. */
const REQUEST_LIMIT = 2000;

export interface TrackInput {
  requests: RequestRecord[];
  /** The Workspace's live tabs (any level; only Sessions the Workspace agent started count). */
  orchestrators: Orchestrator[];
  closed: { closed: ClosedSession; archived: boolean }[];
  /** Tab ids of closed Sessions that were reopened: the new tab carries them on. */
  reopened?: ReadonlySet<string>;
  now?: number;
}

export function trackSessions(input: TrackInput): AgentSessionRow[] {
  const now = input.now ?? Date.now();
  const byReq = new Map(input.requests.map((r) => [r.id, r]));
  const rows = new Map<string, AgentSessionRow>();

  for (const o of input.orchestrators) {
    if (o.level !== 'project' || !o.session) continue;
    const req = o.session.requestId ? (byReq.get(o.session.requestId) ?? null) : null;
    const done = !!o.completedAt || req?.status === 'done';
    const state: AgentSessionState = done ? 'done' : o.needsYou || o.status === 'blocked' || o.phase === 'needs-you' ? 'blocked' : 'running';
    rows.set(o.id, {
      id: o.id,
      requestId: o.session.requestId,
      title: o.name,
      branch: o.session.branch,
      state,
      outcome: o.session.outcome ?? req?.outcome ?? null,
      prs: (req?.prs ?? []).map((p) => ({ url: p.url, number: p.number, state: null })),
      startedAt: req?.createdAt ?? o.lastActivityAt,
      endedAt: done ? (o.completedAt ?? req?.updatedAt ?? now) : null,
      closedId: null,
      archived: !!o.archivedAt,
      cloud: !!o.session.cloud,
    });
  }

  for (const { closed: c, archived } of input.closed) {
    if (!c.requestId || rows.has(c.orchestratorId)) continue;
    const req = byReq.get(c.requestId) ?? null;
    const prs = c.prs.length ? c.prs : (req?.prs ?? []).map((p) => ({ url: p.url, number: p.number, state: null }));
    const delivered = req?.status === 'done' || c.prs.some((p) => p.state === 'merged');
    rows.set(c.orchestratorId, {
      id: c.orchestratorId,
      requestId: c.requestId,
      title: c.name,
      branch: c.branch,
      state: delivered ? 'done' : 'closed',
      outcome: req?.outcome ?? null,
      prs,
      startedAt: req?.createdAt ?? c.closedAt,
      endedAt: c.closedAt,
      closedId: c.id,
      archived,
      cloud: c.runner === 'cloud',
    });
  }

  for (const req of input.requests) {
    for (const s of req.sessions) {
      if (rows.has(s.orchestratorId) || input.reopened?.has(s.orchestratorId)) continue;
      const state: AgentSessionState = req.status === 'done' ? 'done' : req.status === 'cancelled' || now - req.createdAt > NO_TAB_MS ? 'closed' : 'queued';
      rows.set(s.orchestratorId, {
        id: s.orchestratorId,
        requestId: req.id,
        title: s.label || req.text,
        branch: null,
        state,
        outcome: req.outcome ?? null,
        prs: req.prs.map((p) => ({ url: p.url, number: p.number, state: null })),
        startedAt: req.createdAt,
        endedAt: state === 'queued' ? null : req.updatedAt,
        closedId: null,
        archived: false,
        cloud: false,
      });
    }
  }

  const active = (r: AgentSessionRow) => r.state === 'queued' || r.state === 'running' || r.state === 'blocked';
  const at = (r: AgentSessionRow) => (active(r) ? r.startedAt : (r.endedAt ?? r.startedAt));
  // Two groups, each newest first, ties by id: a row never moves for any reason but its own state.
  return [...rows.values()].sort((a, b) => Number(active(b)) - Number(active(a)) || at(b) - at(a) || a.id.localeCompare(b.id));
}

/** A Workspace's tracker rows from the stores. `orchestrators` are the live tabs. */
export function agentSessionRows(workspaceId: string, orchestrators: Orchestrator[], limit?: number): AgentSessionRow[] {
  const all = trackSessions({ requests: listRequests(workspaceId, REQUEST_LIMIT), orchestrators, closed: listClosedAll(workspaceId), reopened: reopenedTabIds(workspaceId) });
  return limit === undefined ? all : all.slice(0, limit);
}
