import { randomBytes } from 'node:crypto';
import { db } from '../store/db.ts';
import { untrustedBlock } from '../untrusted.ts';

/**
 * `watch_agent`: an agent (a Project agent on its Worker, the Workspace agent on a Session, any pane in its scope) asks
 * to be told when that agent finishes its turn, blocks on a prompt, or is gone, instead of polling `read_agent`.
 *
 * pi-bellwether's watch, reshaped for a server (its per-watch herdr sockets, XState actors and Pi reload machinery are
 * not copied):
 * - Watches live in SQLite (`agent_watches`), so a server restart neither loses nor repeats one. Deadlines are absolute
 *   (`expires_at`) and never extended by a restart.
 * - They are evaluated against the fleet's herdr snapshot (`tick`, every `TICK_MS` and on status changes), which sees
 *   cloud Sessions too (the bridge reports their state into their mirror pane): no per-watch socket.
 * - States, one plain union and one pure `transition()`: `running` → `matched` (it finished its turn after working, or
 *   blocked) | `timedOut` | `targetGone` (its pane closed, its agent exited back to the shell, or another agent took the
 *   pane) | `failed` (herdr unreadable past `FAILED_MS`: never mistaken for gone) | `cancelled` (by the caller, or the
 *   caller's own pane closed: pi-bellwether's pane-close rule).
 * - The caller is woken exactly once per watch, with a `[shephrd]` receipt typed into its own pane (`promptPane`, so a
 *   box caller is reached through its box). The receipt's evidence is the target's last message, bounded and fenced as
 *   UNTRUSTED (`untrusted.ts`). A wake herdr refuses (the caller is blocked) is retried every `NOTIFY_RETRY_MS` for
 *   `NOTIFY_FOR_MS`; one that may have landed is never sent again.
 * - Bounded: `MAX_RUNNING` running watches per caller, `MAX_KEPT` finished receipts per Workspace, a timeout of
 *   1–1440 minutes.
 *
 * Importable without herdr: `AgentWatches` takes its world as deps (`watches.test.ts` drives `tick` with a fake one).
 */

db.exec(`CREATE TABLE IF NOT EXISTS agent_watches (
  id TEXT PRIMARY KEY,
  workspace_id TEXT NOT NULL,
  caller_pane TEXT NOT NULL,
  target_pane TEXT NOT NULL,
  until TEXT NOT NULL,
  label TEXT,
  created_at INTEGER NOT NULL,
  expires_at INTEGER NOT NULL,
  status TEXT NOT NULL,
  saw_working INTEGER NOT NULL DEFAULT 0,
  agent_kind TEXT,
  saw_agent INTEGER NOT NULL DEFAULT 0,
  finished_at INTEGER,
  outcome TEXT,
  notified INTEGER NOT NULL DEFAULT 0,
  notify_after INTEGER
)`);
db.exec(`CREATE INDEX IF NOT EXISTS agent_watches_caller ON agent_watches (caller_pane, status)`);

export const WATCH_UNTIL = ['idle', 'blocked'] as const;
export type WatchUntil = (typeof WATCH_UNTIL)[number];
export type WatchStatus = 'running' | 'matched' | 'timedOut' | 'targetGone' | 'failed' | 'cancelled';

export const MAX_RUNNING = 32;
export const MAX_KEPT = 64;
export const MIN_TIMEOUT_MIN = 1;
export const MAX_TIMEOUT_MIN = 1440;
export const DEFAULT_TIMEOUT_MIN = 60;
/** How often running watches are evaluated (and on every status change the fleet reports). */
export const TICK_MS = 5_000;
/** A herdr snapshot older than this fails the running watches (herdr down), rather than calling their targets gone. */
export const FAILED_MS = 3 * 60_000;
/** A pane with no agent yet (one just spawned) is not "gone" until this long after the watch began. */
export const AGENT_GRACE_MS = 90_000;
export const NOTIFY_RETRY_MS = 30_000;
export const NOTIFY_FOR_MS = 30 * 60_000;

export interface Watch {
  id: string;
  workspaceId: string;
  callerPane: string;
  targetPane: string;
  until: WatchUntil[];
  label: string | null;
  createdAt: number;
  expiresAt: number;
  status: WatchStatus;
  /** The target was seen working since the watch began: an idle after that is a finished turn. */
  sawWorking: boolean;
  /** The agent kind first seen in the target pane; another kind there later means it was replaced. */
  agentKind: string | null;
  sawAgent: boolean;
  finishedAt: number | null;
  /** Why it ended: the state matched (`idle`, `blocked`), or what happened. */
  outcome: string | null;
  notified: boolean;
  /** When the next wake may be tried (after a refusal). */
  notifyAfter: number | null;
}

interface Raw {
  id: string;
  workspace_id: string;
  caller_pane: string;
  target_pane: string;
  until: string;
  label: string | null;
  created_at: number;
  expires_at: number;
  status: string;
  saw_working: number;
  agent_kind: string | null;
  saw_agent: number;
  finished_at: number | null;
  outcome: string | null;
  notified: number;
  notify_after: number | null;
}

const toWatch = (r: Raw): Watch => ({
  id: r.id,
  workspaceId: r.workspace_id,
  callerPane: r.caller_pane,
  targetPane: r.target_pane,
  until: JSON.parse(r.until) as WatchUntil[],
  label: r.label,
  createdAt: r.created_at,
  expiresAt: r.expires_at,
  status: r.status as WatchStatus,
  sawWorking: r.saw_working === 1,
  agentKind: r.agent_kind,
  sawAgent: r.saw_agent === 1,
  finishedAt: r.finished_at,
  outcome: r.outcome,
  notified: r.notified === 1,
  notifyAfter: r.notify_after,
});

function save(w: Watch) {
  db.prepare(
    `INSERT OR REPLACE INTO agent_watches (id, workspace_id, caller_pane, target_pane, until, label, created_at, expires_at, status, saw_working, agent_kind, saw_agent, finished_at, outcome, notified, notify_after)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
  ).run(w.id, w.workspaceId, w.callerPane, w.targetPane, JSON.stringify(w.until), w.label, w.createdAt, w.expiresAt, w.status, w.sawWorking ? 1 : 0, w.agentKind, w.sawAgent ? 1 : 0, w.finishedAt, w.outcome, w.notified ? 1 : 0, w.notifyAfter);
}

const select = (where: string, ...args: (string | number)[]): Watch[] =>
  (db.prepare(`SELECT * FROM agent_watches ${where}`).all(...args) as unknown as Raw[]).map(toWatch);

/** What the fleet's last herdr snapshot says about a pane. */
export interface TargetView {
  /** The pane still exists. */
  pane: boolean;
  /** The agent herdr sees in it, if any. */
  agent: { kind: string; status: string } | null;
}

export interface WatchDeps {
  /** The target as of the last snapshot; null when there is no snapshot at all. */
  target(paneId: string): TargetView | null;
  /** How old the last good herdr snapshot is, in ms (Infinity when there was none). */
  snapshotAgeMs(): number;
  /** The watching agent's pane still exists. */
  callerAlive(paneId: string): boolean;
  /** The target's last message or screen, raw: the receipt bounds and fences it. */
  evidence(paneId: string): Promise<string | null>;
  /** Type the receipt into the caller's pane. Throws a coded error when it was refused (nothing typed). */
  wake(callerPane: string, text: string): Promise<unknown>;
  now?: () => number;
}

export class WatchError extends Error {
  status: number;
  constructor(status: number, message: string) {
    super(message);
    this.status = status;
  }
}

type Next = Pick<Watch, 'status' | 'outcome'> & { sawWorking: boolean; agentKind: string | null; sawAgent: boolean };

/**
 * One running watch against what is known now: its next state. Pure. Order matters: a caller that is gone cancels
 * before anything else, a deadline beats a match seen too late, and an unreadable herdr is `failed`, never `targetGone`.
 */
export function transition(w: Watch, view: TargetView | null, ctx: { now: number; snapshotAgeMs: number; callerAlive: boolean }): Next {
  const next: Next = { status: 'running', outcome: null, sawWorking: w.sawWorking, agentKind: w.agentKind, sawAgent: w.sawAgent };
  if (!ctx.callerAlive) return { ...next, status: 'cancelled', outcome: "the watching agent's pane closed" };
  if (ctx.now >= w.expiresAt) return { ...next, status: 'timedOut', outcome: `no match in ${Math.round((w.expiresAt - w.createdAt) / 60_000)} min` };
  if (!view || ctx.snapshotAgeMs > FAILED_MS) {
    if (ctx.snapshotAgeMs > FAILED_MS) return { ...next, status: 'failed', outcome: `herdr could not be read for ${Math.round(ctx.snapshotAgeMs / 60_000)} min; the target's state is unknown` };
    return next;
  }
  if (!view.pane) return { ...next, status: 'targetGone', outcome: 'its pane closed' };
  const a = view.agent;
  if (!a) {
    if (w.sawAgent || ctx.now - w.createdAt > AGENT_GRACE_MS) return { ...next, status: 'targetGone', outcome: 'its agent exited (the pane is back at its shell)' };
    return next;
  }
  next.sawAgent = true;
  if (w.agentKind && a.kind !== w.agentKind) return { ...next, status: 'targetGone', outcome: `another agent (${a.kind}) took over its pane` };
  next.agentKind = w.agentKind ?? a.kind;
  if (a.status === 'working') next.sawWorking = true;
  if (a.status === 'blocked' && w.until.includes('blocked')) return { ...next, status: 'matched', outcome: 'blocked' };
  if ((a.status === 'idle' || a.status === 'done') && next.sawWorking && w.until.includes('idle')) return { ...next, status: 'matched', outcome: 'idle' };
  return next;
}

const STATUS_LINE: Record<Exclude<WatchStatus, 'running'>, string> = {
  matched: 'matched',
  timedOut: 'timed out',
  targetGone: 'target gone',
  failed: 'failed',
  cancelled: 'cancelled',
};

/** The receipt the caller is woken with (and `list` shows): ours, with the target's own text fenced as UNTRUSTED. */
export function receiptText(w: Watch, evidence: string | null): string {
  const what = w.status === 'matched' ? (w.outcome === 'blocked' ? `${w.targetPane} is blocked, waiting on a prompt.` : `${w.targetPane} finished its turn (idle).`) : `${w.targetPane}: ${w.outcome ?? STATUS_LINE[w.status as Exclude<WatchStatus, 'running'>]}.`;
  const lines = [
    `Watch ${w.id}${w.label ? ` (“${w.label}”)` : ''}: ${w.status === 'running' ? 'running' : STATUS_LINE[w.status]}. ${what}`,
    w.status === 'matched' ? 'An observed state, not proof the task is done: read the agent before acting on it.' : '',
  ].filter(Boolean);
  if (evidence) lines.push(untrustedBlock(evidence, { source: `last message of ${w.targetPane}` }));
  return lines.join('\n');
}

export interface StartArgs {
  paneId: string;
  until?: unknown;
  timeoutMin?: unknown;
  label?: unknown;
}

const newId = () => `wt_${randomBytes(5).toString('hex')}`;

export class AgentWatches {
  private deps: WatchDeps;
  private busy: Promise<void> | null = null;
  private timer: NodeJS.Timeout | null = null;

  constructor(deps: WatchDeps) {
    this.deps = deps;
  }

  private now() {
    return (this.deps.now ?? Date.now)();
  }

  /** Evaluate every `TICK_MS` (unref'd); `stop` ends it. Running watches restored from SQLite resume on the first tick. */
  start() {
    if (this.timer) return;
    this.timer = setInterval(() => void this.tick(), TICK_MS);
    this.timer.unref();
  }

  stop() {
    if (this.timer) clearInterval(this.timer);
    this.timer = null;
  }

  /** A new watch by `caller` on `args.paneId`. Scope is the route's to check; this checks the rest. */
  add(caller: { paneId: string; workspaceId: string }, args: StartArgs): Watch {
    const target = String(args.paneId ?? '').trim();
    if (!target) throw new WatchError(400, 'paneId is required');
    if (target === caller.paneId) throw new WatchError(400, 'you cannot watch your own pane');
    const until = args.until === undefined ? [...WATCH_UNTIL] : Array.isArray(args.until) ? [...new Set(args.until)] : null;
    if (!until?.length || !until.every((u): u is WatchUntil => (WATCH_UNTIL as readonly unknown[]).includes(u))) {
      throw new WatchError(400, `until: one or more of ${WATCH_UNTIL.join(', ')} (gone and timeouts always end a watch)`);
    }
    const minutes = args.timeoutMin === undefined ? DEFAULT_TIMEOUT_MIN : Number(args.timeoutMin);
    if (!Number.isFinite(minutes) || minutes < MIN_TIMEOUT_MIN || minutes > MAX_TIMEOUT_MIN) throw new WatchError(400, `timeoutMin: ${MIN_TIMEOUT_MIN}–${MAX_TIMEOUT_MIN}`);
    const running = select(`WHERE caller_pane = ? AND status = 'running'`, caller.paneId);
    if (running.length >= MAX_RUNNING) throw new WatchError(429, `you already have ${MAX_RUNNING} running watches; cancel one first`);
    const dup = running.find((w) => w.targetPane === target && JSON.stringify([...w.until].sort()) === JSON.stringify([...until].sort()));
    if (dup) return dup;
    const view = this.deps.target(target);
    if (view && !view.pane) throw new WatchError(404, `no pane ${target}`);
    const now = this.now();
    const w: Watch = {
      id: newId(),
      workspaceId: caller.workspaceId,
      callerPane: caller.paneId,
      targetPane: target,
      until,
      label: typeof args.label === 'string' && args.label.trim() ? args.label.trim().slice(0, 120) : null,
      createdAt: now,
      expiresAt: now + Math.round(minutes * 60_000),
      status: 'running',
      sawWorking: view?.agent?.status === 'working',
      agentKind: view?.agent?.kind ?? null,
      sawAgent: !!view?.agent,
      finishedAt: null,
      outcome: null,
      notified: false,
      notifyAfter: null,
    };
    save(w);
    return w;
  }

  /** The caller's running watches and its recent finished ones, newest first. */
  list(callerPane: string, limit = 20): Watch[] {
    return select(`WHERE caller_pane = ? ORDER BY (status = 'running') DESC, created_at DESC LIMIT ?`, callerPane, limit);
  }

  get(id: string): Watch | null {
    return select(`WHERE id = ?`, id)[0] ?? null;
  }

  /** Cancel one of the caller's own running watches. No wake: the caller asked for it. */
  cancel(callerPane: string, id: string): Watch {
    const w = this.get(id);
    if (!w || w.callerPane !== callerPane) throw new WatchError(404, `no watch ${id} of yours; watch_agent list shows them`);
    if (w.status !== 'running') return w;
    const done: Watch = { ...w, status: 'cancelled', outcome: 'cancelled by you', finishedAt: this.now(), notified: true };
    save(done);
    return done;
  }

  /** The fleet saw `paneId` go working: a turn that ends between two snapshots still counts. */
  noteWorking(paneId: string) {
    for (const w of select(`WHERE target_pane = ? AND status = 'running' AND saw_working = 0`, paneId)) save({ ...w, sawWorking: true });
  }

  /** Evaluate every running watch, then wake callers whose watch ended. One pass at a time. */
  tick(): Promise<void> {
    if (this.busy) return this.busy;
    this.busy = this.pass().finally(() => (this.busy = null));
    return this.busy;
  }

  private async pass() {
    const now = this.now();
    const age = this.deps.snapshotAgeMs();
    const touched = new Set<string>();
    for (const w of select(`WHERE status = 'running'`)) {
      const n = transition(w, this.deps.target(w.targetPane), { now, snapshotAgeMs: age, callerAlive: this.deps.callerAlive(w.callerPane) });
      const changed = n.status !== w.status || n.sawWorking !== w.sawWorking || n.agentKind !== w.agentKind || n.sawAgent !== w.sawAgent;
      if (!changed) continue;
      const ended = n.status !== 'running';
      // A caller that is gone, or that cancelled, is never woken.
      save({ ...w, ...n, finishedAt: ended ? now : null, notified: n.status === 'cancelled' });
      if (ended) touched.add(w.workspaceId);
    }
    for (const w of select(`WHERE status != 'running' AND notified = 0 ORDER BY finished_at`)) {
      if (w.notifyAfter && w.notifyAfter > now) continue;
      if (!this.deps.callerAlive(w.callerPane) || now - (w.finishedAt ?? now) > NOTIFY_FOR_MS) {
        save({ ...w, notified: true });
        continue;
      }
      const evidence = await this.deps.evidence(w.targetPane).catch(() => null);
      try {
        await this.deps.wake(w.callerPane, receiptText(w, evidence));
        save({ ...w, notified: true });
      } catch (err) {
        const code = (err as { code?: string }).code ?? '';
        // It may have arrived: never sent twice. Refused (the caller is blocked or busy launching): try again later.
        if (MAY_HAVE_LANDED.has(code)) save({ ...w, notified: true });
        else save({ ...w, notifyAfter: now + NOTIFY_RETRY_MS });
      }
    }
    for (const ws of touched) this.prune(ws);
  }

  /** Keep the newest `MAX_KEPT` finished, notified watches of a Workspace. */
  private prune(workspaceId: string) {
    db.prepare(
      `DELETE FROM agent_watches WHERE workspace_id = ? AND status != 'running' AND notified = 1 AND id NOT IN (
         SELECT id FROM agent_watches WHERE workspace_id = ? AND status != 'running' ORDER BY finished_at DESC LIMIT ?)`,
    ).run(workspaceId, workspaceId, MAX_KEPT);
  }
}

/** Wake failures after which the receipt may still have arrived. */
const MAY_HAVE_LANDED = new Set(['prompt_uncertain', 'box_unconfirmed', 'timeout']);

/** A watch as a tool result: its state, and the receipt once it ended. */
export function watchView(w: Watch) {
  return {
    id: w.id,
    paneId: w.targetPane,
    until: w.until,
    label: w.label,
    status: w.status,
    outcome: w.outcome,
    startedAt: new Date(w.createdAt).toISOString(),
    expiresAt: new Date(w.expiresAt).toISOString(),
    ...(w.finishedAt ? { finishedAt: new Date(w.finishedAt).toISOString() } : {}),
  };
}

/** Forget every watch (tests). */
export function clearWatches() {
  db.exec(`DELETE FROM agent_watches`);
}
