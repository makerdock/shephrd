import type { AgentSessionPr, AgentSessionRow, AgentSessionState, ClosedSession, Orchestrator, QueuedSpawn, RequestRecord, SessionOutcome } from '@shephrd/shared';
import { db } from '../store/db.ts';
import { wasMerged } from '../store/merged-prs.ts';
import { getRecord } from '../store/session-records.ts';
import { listClosedAll, reopenedTabIds } from './archive.ts';
import { listRequests } from './ledger.ts';
import { noteSeen, sessionStart, type SessionStart } from './session-starts.ts';

/**
 * The Workspace's Session history: one row per Session, from records that already exist plus `session_starts`.
 *
 * - a **queued** `spawn_session` (the local-agent limit, or the load guard) has no tab and no request yet: it comes from
 *   the queue records, under the queue's own id;
 * - a **live** Project tab gives running / blocked / needs-you / done. One the Workspace agent started carries its
 *   request; one opened by hand has none and is a row too;
 * - a **closed** Session (`closed_sessions`, archived ones too) gives done or closed (`endedAs`);
 * - a Session only the **request ledger** knows had a tab that is gone with no closed record (closed by hand in herdr):
 *   done or closed the same way. One whose tab came up moments ago is still queued, until herdr's snapshot has it.
 *
 * Each row's PR chips carry the state the server last read (`lookupPr`: the Pull requests list, `prInfo`'s cache, the
 * repo reads; `merged`: store/merged-prs.ts): building rows never calls `gh`. Nothing hides: closed and archived rows
 * stay. Done and closed rows are drawn struck out by the apps.
 */

/** How long after its tab came up a Session may be missing from the snapshot (it is starting, not gone). */
export const STARTING_MS = 30_000;
/** What the Workspace state carries (`Workspace.agentSessions`); the route has every row. */
export const STATE_ROWS = 100;
/** How many ledger requests the tracker reads. Requests with Sessions only, so this is far past any list in practice. */
const REQUEST_LIMIT = 2000;

/** What the server last read about a PR, from its caches. Undefined when nothing has read it. */
export type PrLookup = (url: string) => Pick<AgentSessionPr, 'state' | 'checks' | 'title'> | undefined;

export interface TrackInput {
  requests: RequestRecord[];
  /** The Workspace's live tabs (Projects only count). */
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
  /** A tab's recorded start (`session_starts`). */
  startOf?: (orchestratorId: string) => SessionStart | undefined;
  lookupPr?: PrLookup;
  /** PR URLs the Pull requests list puts under a Session (by its tab id), beyond its request and plan. */
  prsOf?: (orchestratorId: string) => readonly string[];
  now?: number;
}

const prNumber = (url: string): number | null => Number(url.match(/\/pull\/(\d+)/)?.[1]) || null;

/** The row's PR chips: each URL once, in the order the sources give them, with the last read state. */
function chips(urls: readonly { url: string; number?: number | null; state?: AgentSessionPr['state'] }[], input: TrackInput): AgentSessionPr[] {
  const seen = new Set<string>();
  const out: AgentSessionPr[] = [];
  for (const p of urls) {
    const key = p.url.toLowerCase();
    if (!p.url || seen.has(key)) continue;
    seen.add(key);
    const read = input.lookupPr?.(p.url);
    const state = read?.state ?? p.state ?? (input.merged?.(p.url) ? 'merged' : null);
    out.push({ url: p.url, number: p.number ?? prNumber(p.url), state, checks: read?.checks ?? null, title: read?.title ?? null });
  }
  return out;
}

/** The best start: recorded at spawn, else the request, else first seen, else `fallback`. */
function startedAt(start: SessionStart | undefined, req: RequestRecord | null, fallback: number): number {
  if (start?.source === 'spawn') return start.at;
  if (req) return req.createdAt;
  return start?.at ?? fallback;
}

/** Decisions that put a delivered request back to work: its delivery is not the end of it. */
const SENT_BACK: ReadonlySet<string> = new Set(['request-changes', 'retry', 'approve-step']);

/**
 * What a Session with no tab ended as. Not from the request's status: closing a Session always sets that to `done`.
 * - `plan` / `ops` / `answer`: done when it delivered and wasn't sent back; a supporting PR merging is not the outcome.
 * - `pr`: done when a PR of its own merged. Its request's PRs count only when no other Session worked on that request.
 * - no request (a Project opened by hand): done when a PR of its own merged.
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
  // A tab the Workspace agent sent work to later (`sendToSession`) is in a request's `sessions` without the stamp.
  const reqOfTab = new Map<string, RequestRecord>();
  for (const r of input.requests) for (const s of r.sessions) if (!reqOfTab.has(s.orchestratorId)) reqOfTab.set(s.orchestratorId, r);
  const rows = new Map<string, AgentSessionRow>();
  const extra = (id: string) => (input.prsOf?.(id) ?? []).map((url) => ({ url }));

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
      harness: null,
      startedAt: q.queuedAt,
      endedAt: null,
      closedId: null,
      archived: false,
      cloud: false,
    });
  }

  for (const o of input.orchestrators) {
    if (o.level !== 'project') continue;
    const requestId = o.session?.requestId ?? null;
    const req = (requestId ? byReq.get(requestId) : undefined) ?? reqOfTab.get(o.id) ?? null;
    const done = !!o.completedAt || (!!o.session && req?.status === 'done');
    const state: AgentSessionState = done
      ? 'done'
      : o.needsYou || o.phase === 'needs-you'
        ? 'needs-you'
        : o.status === 'blocked'
          ? 'blocked'
          : 'running';
    const prs = [...(req?.prs ?? []), ...(o.plan?.pullRequests ?? []).flatMap((p) => (p.url ? [{ url: p.url, number: p.number }] : [])), ...extra(o.id)];
    const lead = o.agents?.[0];
    rows.set(o.id, {
      id: o.id,
      requestId: requestId ?? req?.id ?? null,
      title: o.name,
      branch: o.session?.branch ?? null,
      state,
      outcome: o.session?.outcome ?? req?.outcome ?? null,
      prs: chips(prs, input),
      harness: lead ? (lead.harness && lead.harness !== 'unknown' ? lead.harness : lead.kind !== 'unknown' ? lead.kind : null) : null,
      startedAt: startedAt(input.startOf?.(o.id), req, o.lastActivityAt || now),
      endedAt: done ? (o.completedAt ?? req?.updatedAt ?? now) : null,
      closedId: null,
      archived: !!o.archivedAt,
      cloud: !!o.session?.cloud,
      ...(o.session?.runnerReason ? { runnerReason: o.session.runnerReason } : {}),
      ...(o.session?.runnerCode ? { runnerCode: o.session.runnerCode } : {}),
    });
  }

  for (const { closed: c, archived } of input.closed) {
    if (rows.has(c.orchestratorId)) continue;
    const req = (c.requestId ? byReq.get(c.requestId) : undefined) ?? reqOfTab.get(c.orchestratorId) ?? null;
    // Its own PRs (the closed record's, the Pull requests list's) decide how it ended; the chips add its request's.
    const own = chips([...c.prs, ...extra(c.orchestratorId)], input);
    const ended = endedAs(c.orchestratorId, own, req, input);
    rows.set(c.orchestratorId, {
      id: c.orchestratorId,
      requestId: c.requestId ?? req?.id ?? null,
      title: c.name,
      branch: c.branch,
      state: ended.state,
      outcome: ended.outcome,
      prs: chips([...own, ...(req?.prs ?? [])], input),
      harness: c.agentKind || null,
      startedAt: Math.min(startedAt(input.startOf?.(c.orchestratorId), req, c.closedAt), c.closedAt),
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
      const own = chips(extra(s.orchestratorId), input);
      const ended = endedAs(s.orchestratorId, own, req, input);
      const state: AgentSessionState = starting ? 'queued' : ended.state;
      rows.set(s.orchestratorId, {
        id: s.orchestratorId,
        requestId: req.id,
        title: s.label || req.text,
        branch: null,
        state,
        outcome: ended.outcome,
        prs: chips([...req.prs, ...own], input),
        harness: null,
        startedAt: startedAt(input.startOf?.(s.orchestratorId), req, req.createdAt),
        endedAt: starting ? null : req.updatedAt,
        closedId: null,
        archived: false,
        cloud: false,
      });
    }
  }

  const active = (r: AgentSessionRow) => r.state === 'queued' || r.state === 'running' || r.state === 'blocked' || r.state === 'needs-you';
  const at = (r: AgentSessionRow) => (active(r) ? r.startedAt : (r.endedAt ?? r.startedAt));
  // Two groups, each newest first, ties by id: a row never moves for any reason but its own state.
  return [...rows.values()].sort((a, b) => Number(active(b)) - Number(active(a)) || at(b) - at(a) || a.id.localeCompare(b.id));
}

// ---- The stores' read, cached ----------------------------------------------------------------

interface StoreRead {
  requests: RequestRecord[];
  closed: { closed: ClosedSession; archived: boolean }[];
  reopened: Set<string>;
}

/**
 * A cheap fingerprint of what the tracker reads: every ledger save bumps `updated_at`, a close adds a row, a reopen
 * sets `reopened_at`, and archiving or restoring moves the archived count or time. Indexed aggregates, no JSON parsed.
 */
const FINGERPRINT_SQL = `SELECT
  (SELECT COUNT(*) || ':' || IFNULL(MAX(updated_at), 0) FROM requests WHERE workspace_id = ?1) AS r,
  (SELECT COUNT(*) || ':' || IFNULL(MAX(closed_at), 0) || ':' || COUNT(reopened_at) || ':' || IFNULL(MAX(reopened_at), 0) FROM closed_sessions WHERE workspace_id = ?1) AS c,
  (SELECT COUNT(archived_at) || ':' || IFNULL(MAX(archived_at), 0) FROM list_items WHERE workspace_id = ?1) AS a`;
/** Prepared on first use: the tables belong to other modules (ledger, archive, list items). */
let fingerprintQuery: ReturnType<typeof db.prepare> | null = null;

const storeCache = new Map<string, { key: string; read: StoreRead }>();

/** The ledger, closed list and reopened set of a Workspace, read again only when one of them changed. */
function storeRead(workspaceId: string): StoreRead {
  fingerprintQuery ??= db.prepare(FINGERPRINT_SQL);
  const f = fingerprintQuery.get(workspaceId) as { r: string; c: string; a: string };
  const key = `${f.r}|${f.c}|${f.a}`;
  const hit = storeCache.get(workspaceId);
  if (hit?.key === key) return hit.read;
  const read: StoreRead = { requests: listRequests(workspaceId, REQUEST_LIMIT), closed: listClosedAll(workspaceId), reopened: reopenedTabIds(workspaceId) };
  storeCache.set(workspaceId, { key, read });
  return read;
}

/** Forget the cached store reads (tests). */
export function resetTrackerCacheForTest(): void {
  storeCache.clear();
}

/**
 * A Workspace's Session history rows from the stores (cached by fingerprint; a state build reads only a few counts).
 * `orchestrators` are the live tabs, `queue` its launches still waiting; a Project tab with no start stored gets one
 * here: its last activity when first seen (an upper bound; a request's `createdAt` beats it).
 */
export function agentSessionRows(
  workspaceId: string,
  orchestrators: Orchestrator[],
  queue: QueuedSpawn[],
  limit?: number,
  join: { lookupPr?: PrLookup; prsOf?: (orchestratorId: string) => readonly string[] } = {},
): AgentSessionRow[] {
  const read = storeRead(workspaceId);
  for (const o of orchestrators) if (o.level === 'project') noteSeen(o.id, workspaceId, o.lastActivityAt || Date.now());
  const all = trackSessions({
    ...read,
    orchestrators,
    queue: queue.filter((q) => q.workspaceId === workspaceId),
    merged: wasMerged,
    openedAt: (id) => getRecord(id)?.openedAt ?? null,
    startOf: (id) => sessionStart(id, workspaceId),
    ...join,
  });
  return limit === undefined ? all : all.slice(0, limit);
}

/** The Sessions' branches (live and closed), for tagging a repo PR whose head is one of them. Newest row wins. */
export function sessionsByBranch(rows: readonly AgentSessionRow[]): Map<string, { orchestratorId: string | null; name: string; requestId: string | null }> {
  const m = new Map<string, { orchestratorId: string | null; name: string; requestId: string | null }>();
  for (const r of rows) {
    if (!r.branch || m.has(r.branch)) continue;
    m.set(r.branch, { orchestratorId: r.closedId ? null : r.id, name: r.title, requestId: r.requestId });
  }
  return m;
}
