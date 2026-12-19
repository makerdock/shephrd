import { randomUUID } from 'node:crypto';
import os from 'node:os';
import type { LocalSlots, SlotAgent, SlotQueueItem, SlotQueuedResult } from '@shephrd/shared';

/**
 * The hard local-agent limit (docs/API.md "Local agent limit"): the load guard reacts to load, which is too late (7+ agents
 * on a 4-core box swapped before anything queued). This counts local agent processes instead, and over the limit new local
 * starts wait in a FIFO queue that survives a restart.
 *
 * - **Counted**: every herdr agent Shephrd started or merely sees (Sessions, Projects, Workers, idea agents, fleet tabs),
 *   across all Workspaces. Not Workspace agents (in-process), not cloud mirror panes (the caller filters them in `agents()`).
 * - **Admission** (`admit`): a start under the limit runs at once and holds a slot until herdr shows its agent
 *   (`RESERVE_MS` after it returns); over it, the start is queued as a serializable `QueueRecord` and `kick()` starts it when
 *   a slot frees. An `auto` cloud route runs first when asked (Instabox on, no explicit `runner: 'local'`).
 * - **Restart**: records are written to the store on every change; `restore()` re-queues them through the registered
 *   `launchers` (a record whose launcher is gone, or whose Workspace vanished, is dropped with a note).
 * - **Slots count working agents** (`slot-count.ts` marks `counted` on each agent; done/idle past a grace period, long-blocked and idle Ideas panes are released). Counting only.
 * - Never kills an agent. The load guard stays a second, softer signal underneath (`start` goes through it).
 */

/** How long a launch that just returned keeps its slot while herdr's snapshot catches up. */
export const RESERVE_MS = 5000;
const MB_PER_AGENT = 1200;

/** min(cores − 1, memory ÷ 1.2 GB), at least 1: 4 cores / 7.7 GB gives 3. */
export function defaultLimit(cores = os.cpus().length, totalBytes = os.totalmem()): number {
  return Math.max(1, Math.min(cores - 1, Math.floor(totalBytes / 1024 ** 2 / MB_PER_AGENT)));
}

export type LaunchKind = SlotQueueItem['kind'];

/** What a queued launch needs to start again, as JSON. `payload` is the tool's arguments; `callerPaneId` is who to tell. */
export interface QueueRecord {
  id: string;
  kind: LaunchKind;
  label: string;
  workspaceId: string | null;
  queuedAt: number;
  reason: string;
  payload: unknown;
  callerPaneId: string | null;
  explicitLocal: boolean;
  /** Why it is pinned here (`RunnerCode` + text), for the row. Absent on records from before this field: `explicitLocal` alone still pins them. */
  localOnly?: { code: string; reason: string };
}

/** Rebuilds a record's start after a restart. `start` returns the result; `notify` tells the caller the outcome. */
export interface Launcher {
  start(rec: QueueRecord): Promise<unknown>;
  notify(rec: QueueRecord, result: unknown, err: Error | null): void;
  /** Starts it in a cloud box instead (Sessions and Projects). Absent: not movable. */
  toCloud?(rec: QueueRecord): Promise<unknown>;
}

export interface SlotsDeps {
  /** Local agents now (cloud mirror panes and Workspace agents already left out). */
  agents(): SlotAgent[];
  /** User's limit, or null for the default. */
  limit(): number | null;
  defaultLimit(): number;
  /** Launches holding a slot elsewhere (the load guard's queue). */
  held?(): number;
  now(): number;
  /** Instabox is on: "Move to cloud" is offered. */
  cloudOn?(): boolean;
  store?: { read(): QueueRecord[]; write(recs: QueueRecord[]): void };
  emit?(): void;
}

export interface AdmitOpts<T> {
  what: { kind: LaunchKind; label: string; workspaceId: string | null; payload: unknown; callerPaneId: string | null; explicitLocal?: boolean; localOnly?: { code: string; reason: string } };
  /** The real start (through the load guard). */
  start: () => Promise<T>;
  /** Called when a queued launch finally starts, or fails. */
  onStart?: (result: T | null, err: Error | null) => void;
  /** Tried first when the box is full (Instabox on and not `runner: 'local'`); if it throws, the launch queues. Ignored for an `explicitLocal` launch. */
  cloud?: () => Promise<T>;
}

interface Live {
  rec: QueueRecord;
  start: () => Promise<unknown>;
  onStart: (r: unknown, err: Error | null) => void;
  /** Claimed by a move to the cloud that is still running: not startable (kick), not cancellable, not movable again. */
  moving?: boolean;
}

export class LocalSlotQueue {
  private deps: SlotsDeps;
  private queue: Live[] = [];
  /** Launches that returned but may not show in herdr yet: the count they bring `used` to, until `until`. */
  private reserved: Array<{ until: number; floor: number }> = [];
  private starting = 0;
  private launchers = new Map<LaunchKind, Launcher>();
  private draining = false;
  private timer: NodeJS.Timeout | null = null;
  /** Told how a move to the cloud ended (`moveToCloud` runs it in the background): `out` the cloud start's result, or `err`. */
  onMove: ((rec: QueueRecord, out: unknown, err: Error | null) => void) | null = null;

  constructor(deps: SlotsDeps) {
    this.deps = deps;
  }

  register(kind: LaunchKind, l: Launcher) {
    this.launchers.set(kind, l);
  }

  limit() {
    return this.deps.limit() ?? this.deps.defaultLimit();
  }

  used() {
    const now = this.deps.now();
    this.reserved = this.reserved.filter((r) => r.until > now);
    // A reservation's floor is the count once its agent shows, so the agent and its reservation are never added twice.
    const live = this.deps.agents().filter((a) => a.counted !== false).length + this.starting + (this.deps.held?.() ?? 0);
    return Math.max(live, ...this.reserved.map((r) => r.floor));
  }

  private free() {
    return this.used() < this.limit();
  }

  /** Run `opts.start` now when a slot is free (and nobody is queued ahead), else queue it (or send it to the cloud). */
  async admit<T>(opts: AdmitOpts<T>): Promise<{ queued: false; result: T; routed?: 'cloud' } | SlotQueuedResult> {
    if (this.queue.length === 0 && this.free()) return { queued: false, result: await this.run(opts.start) };
    // A launch pinned to this machine on purpose is never routed to the cloud here: only the apps' override moves it.
    if (opts.cloud && opts.what.explicitLocal !== true) {
      try {
        return { queued: false, result: await opts.cloud(), routed: 'cloud' };
      } catch (err) {
        console.log(`[slots] cloud route refused (${(err as Error).message}); queueing "${opts.what.label}"`);
      }
    }
    const used = this.used();
    const limit = this.limit();
    const rec: QueueRecord = {
      id: `sq_${randomUUID().slice(0, 8)}`,
      ...opts.what,
      explicitLocal: opts.what.explicitLocal === true,
      ...(opts.what.explicitLocal === true && opts.what.localOnly ? { localOnly: opts.what.localOnly } : {}),
      queuedAt: this.deps.now(),
      reason: `${used} of ${limit} local agents are running (Settings → Local agents at once)`,
    };
    this.queue.push({ rec, start: opts.start, onStart: (opts.onStart ?? (() => {})) as Live['onStart'] });
    this.persist();
    return { queued: true, id: rec.id, position: this.queue.length, reason: `Queued: ${rec.reason}. It starts by itself when one finishes.`, limit, used };
  }

  private async run<T>(start: () => Promise<T>): Promise<T> {
    const floor = this.used() + 1;
    this.starting++;
    try {
      return await start();
    } finally {
      this.starting--;
      this.reserved.push({ until: this.deps.now() + RESERVE_MS, floor });
    }
  }

  /** Start queued launches while slots are free (FIFO). Call it whenever agents change; `watch()` also polls. */
  async kick(): Promise<void> {
    if (this.draining) return;
    this.draining = true;
    try {
      while (this.free()) {
        // A launch claimed by a move to the cloud is not ours to start here.
        const e = this.queue.find((x) => !x.moving);
        if (!e) break;
        this.queue = this.queue.filter((x) => x !== e);
        this.persist();
        try {
          const r = await this.run(e.start);
          e.onStart(r, null);
        } catch (err) {
          e.onStart(null, err as Error);
        }
      }
    } finally {
      this.draining = false;
    }
  }

  watch(everyMs = 3000) {
    if (this.timer) return;
    this.timer = setInterval(() => void this.kick().then(() => this.deps.emit?.()), everyMs);
    this.timer.unref();
  }

  stop() {
    if (this.timer) clearInterval(this.timer);
    this.timer = null;
  }

  /** Cancel a queued launch. False when it isn't queued (already started). */
  cancel(id: string): boolean {
    const i = this.queue.findIndex((e) => e.rec.id === id && !e.moving);
    if (i < 0) return false;
    const [e] = this.queue.splice(i, 1);
    this.persist();
    e!.onStart(null, new Error('cancelled by the user'));
    return true;
  }

  /**
   * Start a queued Session/Project in a cloud box instead. Returns at once: the launch is claimed here, synchronously and
   * before any await, so a second call (or `kick()`, or `cancel()`) cannot also take it, and the box is made in the
   * background (about a minute or three). The outcome goes to `onMove`; a failure puts the launch back in the queue
   * (nothing is lost). Throws when it cannot be claimed: not queued any more, already moving, or not movable.
   * A launch pinned to this machine on purpose (`explicitLocal`: a `runner: 'local'` with a reason, a Workspace pin, a
   * fallback) is refused unless `override` is true, which only the apps' route passes after the user confirms.
   */
  moveToCloud(id: string, opts: { override?: boolean } = {}): { accepted: true; id: string } {
    const e = this.queue.find((x) => x.rec.id === id);
    if (!e) throw new Error('that launch is no longer queued');
    if (e.moving) throw new Error('that launch is already being moved to the cloud');
    if (e.rec.explicitLocal && opts.override !== true) throw new Error(`pinned to this machine (${e.rec.localOnly?.reason ?? 'local on purpose'}); it is not moved to the cloud without an explicit override`);
    const l = this.launchers.get(e.rec.kind);
    if (!l?.toCloud) throw new Error(`a ${e.rec.kind} can't move to the cloud`);
    e.moving = true;
    this.persist();
    void this.runMove(e, l.toCloud.bind(l));
    return { accepted: true, id };
  }

  private async runMove(e: Live, toCloud: (rec: QueueRecord) => Promise<unknown>) {
    try {
      const out = await toCloud(e.rec);
      this.queue = this.queue.filter((x) => x !== e);
      this.persist();
      this.tellMove(e.rec, out, null);
    } catch (err) {
      e.moving = false;
      this.persist();
      this.tellMove(e.rec, null, err as Error);
      void this.kick();
    }
  }

  private tellMove(rec: QueueRecord, out: unknown, err: Error | null) {
    try {
      this.onMove?.(rec, out, err);
    } catch (e) {
      console.error('[slots] move report failed:', (e as Error).message);
    }
  }

  /** Re-queue what the last run left in the store, rebuilt through the registered launchers. Returns how many. */
  restore(): number {
    let n = 0;
    for (const rec of this.deps.store?.read() ?? []) {
      const l = this.launchers.get(rec.kind);
      if (!l) {
        console.warn(`[slots] dropped queued ${rec.kind} "${rec.label}": no launcher`);
        continue;
      }
      this.queue.push({ rec, start: () => l.start(rec), onStart: (r, err) => l.notify(rec, r, err) });
      n++;
    }
    this.persist(false);
    return n;
  }

  private persist(emit = true) {
    this.deps.store?.write(this.queue.map((e) => e.rec));
    if (emit) this.deps.emit?.();
  }

  snapshot(): LocalSlots {
    const custom = this.deps.limit() !== null;
    const cloud = this.deps.cloudOn?.() === true;
    return {
      limit: this.limit(),
      defaultLimit: this.deps.defaultLimit(),
      custom,
      used: this.used(),
      agents: this.deps.agents(),
      queue: this.queue.map((e, i) => ({
        id: e.rec.id,
        kind: e.rec.kind,
        label: e.rec.label,
        workspaceId: e.rec.workspaceId,
        queuedAt: e.rec.queuedAt,
        position: i + 1,
        reason: e.rec.reason,
        canMoveToCloud: cloud && !e.moving && !e.rec.explicitLocal && !!this.launchers.get(e.rec.kind)?.toCloud,
        ...(e.rec.explicitLocal ? { localOnly: e.rec.localOnly ?? { code: 'pinned', reason: 'local on purpose' }, canOverrideToCloud: cloud && !e.moving && !!this.launchers.get(e.rec.kind)?.toCloud } : {}),
        ...(e.moving ? { moving: true } : {}),
        explicitLocal: e.rec.explicitLocal,
      })),
    };
  }

  /** The `<shephrd-context>` lines for the Workspace agent. */
  contextLine(): string {
    const s = this.snapshot();
    const head = `## Local agents: ${s.used} of ${s.limit} slots used${s.queue.length ? `, ${s.queue.length} queued` : ''}`;
    const lines = s.queue.map((q) => `- #${q.position} ${q.kind} "${q.label}" queued since ${new Date(q.queuedAt).toISOString().slice(11, 16)}Z${q.canMoveToCloud ? ' (can move to cloud)' : ''}${q.localOnly ? ` (local only: ${q.localOnly.reason}; do not move it to the cloud)` : ''}`);
    if (s.used >= s.limit) lines.unshift('- the limit is full: spawn_session / start_project / spawn_worker queue (FIFO) and start by themselves when an agent closes; tell the user, and prefer a cloud Session when Instabox is on');
    return [head, ...lines].join('\n');
  }
}
