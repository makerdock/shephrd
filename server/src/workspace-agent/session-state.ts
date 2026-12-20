/**
 * The session state projection: the canonical state plane, one materialized row per project-level Orchestrator
 * answering "what is this agent doing right now" in microseconds, for the decision-model layer and the UIs alike.
 *
 * Why SQLite and not JSON files: every other store already shares the one `node:sqlite` handle (store/db.ts, WAL,
 * `busy_timeout`, automatic secret redaction on every bound string). JSON files would re-invent atomic writes and
 * redaction for no win — the projection is small (one row per tab) and a write is one bound statement.
 *
 * Event-driven, never a poller: rows change only when something happens —
 * - `orchestrator-added` / `orchestrator-removed` (the spawn/close lifecycle): a row appears, or closes to `done`;
 * - `agent-status` on the Lead pane: the status, and on a turn end the closing reply becomes `lastResponse`;
 * - `worker-status` / `worker-gone`: the Session heard something (`lastEventAt`), the Worker's own state is not the Session's;
 * - `pr-opened`: `prUrl`;
 * - `report_to_workspace` arrivals (`reported()`, called from routes.ts `/mcp/report`): `unreadReports` + `lastResponse`;
 * - todo writes (`todosChanged()`, called from hierarchy/todos.ts): the open count.
 *
 * Reconciliation runs once on the first state snapshot after wiring (herdr re-sends every tab on connect, so live
 * Sessions all fire `orchestrator-added` anyway): rows whose Orchestrator is gone close to `done`, fields are refreshed
 * from the snapshot. Rows prune after `PRUNE_MS` closed, so the plane doesn't grow forever.
 *
 * `health` is never stored: it is derived at read time (`deriveHealth`) from `status` + `lastEventAt`, so it can't go
 * stale in the database. The pure pieces (`deriveHealth`, `rowFrom`, `patchFor`) are exported for the tests.
 */
import type { AgentStatus, Orchestrator, SessionState, SpawnedAgent, WorkKind } from '@shephrd/shared';
import type { Fleet } from '../fleet.ts';
import { db, parseJson } from '../store/db.ts';
import { getTodos, openTodos } from '../store/session-todos.ts';

/** Working with nothing heard for this long reads `stalled` (a turn can run long, so not sooner). */
export const STALLED_MS = 15 * 60_000;
/** A closed row is pruned after a week. */
export const PRUNE_MS = 7 * 24 * 3600_000;

db.exec(`
  CREATE TABLE IF NOT EXISTS session_states (
    id TEXT PRIMARY KEY,
    workspace_id TEXT NOT NULL,
    updated_at INTEGER NOT NULL,
    json TEXT NOT NULL
  );
  CREATE INDEX IF NOT EXISTS session_states_ws ON session_states (workspace_id, updated_at);
`);

/** The stored row: the wire `SessionState` minus `health` (derived at read) — plus `closedAt` for pruning. */
interface StoredState {
  id: string;
  workspaceId: string;
  name: string;
  kind: WorkKind | null;
  status: AgentStatus;
  lastResponse: { text: string; at: number } | null;
  openTodos: number;
  runner: 'local' | 'cloud';
  branch: string | null;
  prUrl: string | null;
  unreadReports: number;
  lastEventAt: number;
  updatedAt: number;
  /** When the tab closed (status went `done` by removal); null while live. */
  closedAt: number | null;
}

/** `health`, computed at read time so a stored row never goes stale. Pure. */
export function deriveHealth(s: Pick<SessionState, 'status' | 'lastEventAt'>, now: number): SessionState['health'] {
  if (s.status === 'unknown') return 'unknown';
  if (s.status === 'working' && now - s.lastEventAt > STALLED_MS) return 'stalled';
  return 'ok';
}

/** A stored row as the wire type. Pure. */
export function toWire(s: StoredState, now: number): SessionState {
  const { closedAt: _closedAt, ...rest } = s;
  return { ...rest, health: deriveHealth(s, now) };
}

/** A fresh row from a live Orchestrator. Pure. */
export function rowFrom(o: Orchestrator, now: number): StoredState {
  return {
    id: o.id,
    workspaceId: o.workspaceId,
    name: o.name,
    kind: o.session?.kind ?? null,
    status: o.status,
    lastResponse: null,
    openTodos: openTodos(getTodos(o.id)).length,
    runner: o.session?.cloud ? 'cloud' : 'local',
    branch: o.session?.branch ?? null,
    prUrl: null,
    unreadReports: 0,
    lastEventAt: now,
    updatedAt: now,
    closedAt: null,
  };
}

export class SessionStateStore {
  private readonly nowFn: () => number;
  private readonly listeners = new Set<(session: SessionState) => void>();

  constructor(now: () => number = () => Date.now()) {
    this.nowFn = now;
  }

  /** Told about every projection write, with the wire row. Returns the unsubscribe. */
  onChange(fn: (session: SessionState) => void): () => void {
    this.listeners.add(fn);
    return () => this.listeners.delete(fn);
  }

  private now() {
    return this.nowFn();
  }

  private read(id: string): StoredState | null {
    const row = db.prepare(`SELECT json FROM session_states WHERE id = ?`).get(id) as { json: string } | undefined;
    return row ? parseJson<StoredState>(row.json) : null;
  }

  private write(s: StoredState): SessionState {
    s.updatedAt = this.now();
    db.prepare(`INSERT OR REPLACE INTO session_states (id, workspace_id, updated_at, json) VALUES (?, ?, ?, ?)`).run(s.id, s.workspaceId, s.updatedAt, JSON.stringify(s));
    const wire = toWire(s, this.now());
    for (const fn of this.listeners) {
      try {
        fn(wire);
      } catch (err) {
        console.error('[session-state] onChange listener failed:', (err as Error).message);
      }
    }
    return wire;
  }

  /** Patch fields of a row that exists; no-op when it doesn't (a closed Session's late events are nothing). */
  patch(id: string, fields: Partial<Omit<StoredState, 'id' | 'updatedAt'>>): SessionState | null {
    const s = this.read(id);
    if (!s) return null;
    return this.write({ ...s, ...fields });
  }

  /** The row for a live Orchestrator, created when missing, freshened (never downgraded) when present. */
  ensure(o: Orchestrator): SessionState {
    const existing = this.read(o.id);
    if (!existing) return this.write(rowFrom(o, this.now()));
    // A row that outlived its tab (closed, then a tab with the same id — herdr ids don't repeat, but a restart's
    // reconcile can meet a stale one) is reopened fresh.
    const reopened = existing.closedAt !== null;
    return this.write({
      ...existing,
      workspaceId: o.workspaceId,
      name: o.name,
      kind: o.session?.kind ?? existing.kind,
      status: o.status,
      runner: o.session?.cloud ? 'cloud' : 'local',
      branch: o.session?.branch ?? existing.branch,
      openTodos: openTodos(getTodos(o.id)).length,
      closedAt: null,
      lastResponse: reopened ? null : existing.lastResponse,
      unreadReports: reopened ? 0 : existing.unreadReports,
      prUrl: reopened ? null : existing.prUrl,
    });
  }

  /** The Lead agent's status changed. A turn end with a reply is recorded by `responded`, not here. */
  status(o: Orchestrator, to: AgentStatus): SessionState | null {
    const s = this.read(o.id);
    if (!s) return null;
    return this.write({
      ...s,
      status: to,
      lastEventAt: this.now(),
      // Re-engaged: reports it sent before going back to work have been read into the run.
      unreadReports: to === 'working' ? 0 : s.unreadReports,
    });
  }

  /** The agent said something: its closing reply, or a report's summary. */
  responded(id: string, text: string): SessionState | null {
    return this.patch(id, { lastResponse: { text: text.slice(0, 2000), at: this.now() }, lastEventAt: this.now() });
  }

  /** A `report_to_workspace` arrived: one more unread, and the summary is the last thing heard. */
  reported(id: string, summary: string): SessionState | null {
    const s = this.read(id);
    if (!s) return null;
    return this.write({ ...s, unreadReports: s.unreadReports + 1, lastResponse: { text: summary.slice(0, 2000), at: this.now() }, lastEventAt: this.now() });
  }

  /** Something happened around the Session (a Worker moved, a hook fired): it is alive at `now`. */
  touched(id: string): SessionState | null {
    return this.patch(id, { lastEventAt: this.now() });
  }

  /** The todo list changed: recount the open items. */
  todosChanged(id: string): SessionState | null {
    return this.patch(id, { openTodos: openTodos(getTodos(id)).length, lastEventAt: this.now() });
  }

  /** Its PR was opened (the first one sticks). */
  prOpened(id: string, url: string): SessionState | null {
    const s = this.read(id);
    if (!s || s.prUrl) return s ? toWire(s, this.now()) : null;
    return this.write({ ...s, prUrl: url, lastEventAt: this.now() });
  }

  /** The tab closed: `done` from now on, pruned after `PRUNE_MS`. Idempotent. */
  closed(id: string): SessionState | null {
    const s = this.read(id);
    if (!s || s.closedAt !== null) return null;
    return this.write({ ...s, status: 'done', closedAt: this.now(), lastEventAt: this.now() });
  }

  get(id: string): SessionState | null {
    const s = this.read(id);
    return s ? toWire(s, this.now()) : null;
  }

  /** Every projection in the Workspace, live ones first, then recently closed, freshest first. */
  list(workspaceId: string): SessionState[] {
    const rows = db.prepare(`SELECT json FROM session_states WHERE workspace_id = ? ORDER BY updated_at DESC`).all(workspaceId) as { json: string }[];
    const now = this.now();
    return rows.map((r) => toWire(parseJson<StoredState>(r.json), now));
  }

  /** Every workspace id with any row (the SSE stream scope check). */
  workspaceIds(): string[] {
    return (db.prepare(`SELECT DISTINCT workspace_id FROM session_states`).all() as { workspace_id: string }[]).map((r) => r.workspace_id);
  }

  /**
   * The one startup reconciliation, on the first herdr snapshot: rows for tabs that no longer exist close to `done`
   * (never resurrected by a late event), rows for live tabs freshen. Returns how many closed. Prunes old closed rows.
   */
  reconcile(fleet: Pick<Fleet, 'orchestrators'>): { closed: number; pruned: number } {
    const live = new Map(fleet.orchestrators().filter((o) => o.level === 'project').map((o) => [o.id, o]));
    let closed = 0;
    const rows = db.prepare(`SELECT id, json FROM session_states`).all() as { id: string; json: string }[];
    for (const row of rows) {
      const s = parseJson<StoredState>(row.json);
      if (s.closedAt !== null) continue;
      const o = live.get(s.id);
      if (o) this.ensure(o);
      else if (this.closed(s.id)) closed++;
    }
    const cutoff = this.now() - PRUNE_MS;
    const pruned = db.prepare(`DELETE FROM session_states WHERE json LIKE '%"closedAt":%' AND updated_at < ?`).run(cutoff).changes;
    return { closed, pruned: Number(pruned) };
  }
}

/** The process-wide store: one per server, wired once from workspace-agent/routes.ts. */
export const sessionStates = new SessionStateStore();

/**
 * Wire the projection into the fleet's events (the same paths reports.ts listens to). Returns the store.
 * `reconcile` runs once, on the first state event after wiring: before it herdr hasn't answered, so no row may close.
 */
export function wireSessionState(fleet: Fleet, store: SessionStateStore = sessionStates): SessionStateStore {
  let reconciled = false;
  const reconcileOnce = () => {
    if (reconciled) return;
    reconciled = true;
    try {
      const r = store.reconcile(fleet);
      if (r.closed || r.pruned) console.log(`[session-state] reconcile: ${r.closed} closed, ${r.pruned} pruned`);
    } catch (err) {
      console.error('[session-state] reconcile failed:', (err as Error).message);
    }
  };
  const onEvent = (ev: unknown) => {
    if (ev && typeof ev === 'object' && (ev as { type?: string }).type === 'state') reconcileOnce();
  };
  fleet.on('event', onEvent);
  // No state within a minute (herdr down at startup): reconcile anyway, so stale rows don't look live forever.
  const fallback = setTimeout(reconcileOnce, 60_000);
  fallback.unref?.();

  fleet.on('orchestrator-added', (e: { orchestrator: Orchestrator }) => {
    if (e.orchestrator.level !== 'project') return;
    store.ensure(e.orchestrator);
  });

  fleet.on('orchestrator-removed', (e: { id: string }) => {
    store.closed(e.id);
  });

  fleet.on('agent-status', (e: { orchestrator: Orchestrator; agent: { paneId: string }; from: AgentStatus; to: AgentStatus }) => {
    const o = e.orchestrator;
    if (o.level !== 'project' || e.agent.paneId !== o.leadPaneId) return;
    if (!store.get(o.id)) store.ensure(o);
    store.status(o, e.to);
    if (e.from === 'working' && (e.to === 'idle' || e.to === 'done')) {
      // The closing reply, as in reports.ts: what the agent last said is the Session's `lastResponse`.
      void fleet
        .lastMessage(o.leadPaneId)
        .then((reply) => {
          if (reply) store.responded(o.id, reply);
        })
        .catch(() => {});
    }
  });

  const workerMoved = (orchestratorId: string) => store.touched(orchestratorId);
  fleet.on('worker-status', (e: { orchestrator: Orchestrator; worker: SpawnedAgent }) => {
    if (e.orchestrator.level === 'project') workerMoved(e.orchestrator.id);
  });
  fleet.on('worker-gone', (e: { orchestratorId: string }) => workerMoved(e.orchestratorId));

  fleet.on('pr-opened', (e: { orchestrator: Orchestrator; url: string }) => {
    store.prOpened(e.orchestrator.id, e.url);
  });

  return store;
}
