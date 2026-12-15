import type { AgentSessionRow, AgentSessionState, ClosedSession, Orchestrator, QueuedSpawn, RequestRecord, SessionOutcome } from '@shephrd/shared';
import { listClosedAll, reopenedTabIds } from './archive.ts';
import { listRequests } from './ledger.ts';
import { wasMerged } from '../store/merged-prs.ts';
import { getRecord } from '../store/session-records.ts';

/**
 * The Workspace agent's Session tracker: one row per Session it started, from records that already exist (no table).
 *
 * - a **queued** `spawn_session` (the local-agent limit, or the load guard) has no tab and no request yet: it comes from
 *   the queue records, under the queue's own id;
 * - a **live** tab with `session` set (the Workspace agent spawned it) gives running / blocked / done;
 * - a **closed** Session (`closed_sessions`, archived ones too) gives done or closed (`endedAs`);
 * - a Session only the **request ledger** knows had a tab that is gone with no closed record (closed by hand in herdr):
 *   done or closed the same way. One whose tab came up moments ago is still queued, until herdr's snapshot has it.
 *
 * Nothing hides: closed and archived rows stay. Done and closed rows are drawn struck out by the apps.
 */

/** How long after its tab came up a Session may be missing from the snapshot (it is starting, not gone). */
export const STARTING_MS = 30_000;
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
  /** Launches waiting for a slot or for load to drop; only `session` ones count. */
  queue?: QueuedSpawn[];
  /** Whether a PR was read as merged (store/merged-prs.ts). */
  merged?: (url: string) => boolean;
  /** When a tab's Session came up (store/session-records.ts); null when there is no record. */
  openedAt?: (tabId: string) => number | null;
  now?: number;
}

/** Decisions that put a delivered request back to work: its delivery is not the end of it. */
const SENT_BACK: ReadonlySet<string> = new Set(['request-changes', 'retry', 'approve-step']);

/**
 * What a Session with no tab ended as. Not from the request's status: closing a Session always sets that to `done`.
 * - `plan` / `ops` / `answer`: done when it delivered and wasn't sent back; a supporting PR merging is not the outcome.
 * - `pr`: done when a PR of its own merged. Its request's PRs count only when no other Session worked on that request.
 */
function endedAs(id: string, prs: { url: string; state?: string | null }[], req: RequestRecord | null, input: TrackInput): { state: 'done' | 'closed'; outcome: SessionOutcome | null } {
  const gone = (s: string) => !!input.reopened?.has(s);
  const d = req?.delivery ?? null;
  const asked = req?.outcome ?? null;
  // Its own delivery says what its outcome was: a later Session on the same request may have changed `req.outcome`.
  const own = !!d && (d.orchestratorId ? d.orchestratorId === id || (gone(d.orchestratorId) && d.outcome === asked) : d.outcome === asked);
  const outcome = own ? d!.outcome : asked;
  if (own) return { state: SENT_BACK.has(req!.decision?.kind ?? '') ? 'closed' : 'done', outcome };
  if (outcome && outcome !== 'pr') return { state: 'closed', outcome };
  const shared = (req?.sessions ?? []).some((s) => s.orchestratorId !== id && s.orchestratorId !== d?.orchestratorId && !gone(s.orchestratorId));
  const mine = prs.length || shared ? prs : (req?.prs ?? []);
  const merged = mine.some((p) => ('state' in p && p.state === 'merged') || !!input.merged?.(p.url));
  return { state: merged ? 'done' : 'closed', outcome };
}

export function trackSessions(input: TrackInput): AgentSessionRow[] {
  const now = input.now ?? Date.now();
  const byReq = new Map(input.requests.map((r) => [r.id, r]));
  const rows = new Map<string, AgentSessionRow>();

  const reqPrs = (req: RequestRecord | null) => (req?.prs ?? []).map((p) => ({ url: p.url, number: p.number, state: input.merged?.(p.url) ? ('merged' as const) : null }));

  for (const q of input.queue ?? []) {
    if (q.kind !== 'session') continue;
    rows.set(q.id, {
      id: q.id,
      requestId: null,
      title: q.label,
      branch: null,
      state: 'queued',
      outcome: null,
      prs: [],
      startedAt: q.queuedAt,
      endedAt: null,
      closedId: null,
      archived: false,
      cloud: false,
    });
  }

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
      prs: reqPrs(req),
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
    const ended = endedAs(c.orchestratorId, c.prs, req, input);
    rows.set(c.orchestratorId, {
      id: c.orchestratorId,
      requestId: c.requestId,
      title: c.name,
      branch: c.branch,
      state: ended.state,
      outcome: ended.outcome,
      prs: c.prs.length ? c.prs : reqPrs(req),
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
      const openedAt = input.openedAt?.(s.orchestratorId) ?? null;
      const starting = req.status !== 'cancelled' && openedAt !== null && now - openedAt < STARTING_MS;
      const ended = endedAs(s.orchestratorId, [], req, input);
      const state: AgentSessionState = starting ? 'queued' : ended.state;
      rows.set(s.orchestratorId, {
        id: s.orchestratorId,
        requestId: req.id,
        title: s.label || req.text,
        branch: null,
        state,
        outcome: ended.outcome,
        prs: reqPrs(req),
        startedAt: req.createdAt,
        endedAt: starting ? null : req.updatedAt,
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

/** A Workspace's tracker rows from the stores. `orchestrators` are the live tabs, `queue` its launches still waiting. */
export function agentSessionRows(workspaceId: string, orchestrators: Orchestrator[], queue: QueuedSpawn[], limit?: number): AgentSessionRow[] {
  const all = trackSessions({
    requests: listRequests(workspaceId, REQUEST_LIMIT),
    orchestrators,
    closed: listClosedAll(workspaceId),
    reopened: reopenedTabIds(workspaceId),
    queue: queue.filter((q) => q.workspaceId === workspaceId),
    merged: wasMerged,
    openedAt: (id) => getRecord(id)?.openedAt ?? null,
  });
  return limit === undefined ? all : all.slice(0, limit);
}
