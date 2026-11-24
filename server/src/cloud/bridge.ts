/**
 * The bridge: how a cloud Session's reports reach Shephrd. The box never connects to the Mac; the Mac reads it.
 *
 * Per tracked box (one per cloud Session tab):
 * - **Working or blocked**: every `pollMs` (3 s) read the outbox from the last offset over exec, deliver each new entry
 *   once (id dedupe), and hold an activity lease so the box doesn't idle-pause while the model is thinking.
 * - **Idle**: every `idleCheckMs` (30 s) ask the provider's list for the box's state, which doesn't wake it. Only a
 *   running box is read (someone typed in the mirror pane); a paused one is left asleep and costs disk only.
 * - **Gone**: the pane is reported `unknown`.
 *
 * Delivery is `deliver(route, paneId, body)`: the same local routes the plugin calls outside the cloud, named by the
 * entry's kind (never by the box), with the mirror pane as the caller, so `scope.ts` and `guard.ts` apply unchanged.
 * Hook events also set the pane's herdr agent state (`pane.report_agent`).
 */
import { OUTBOX_ROUTES, OutboxDedupe, type OutboxEntry, isStale, parseOutboxChunk, stateForHook } from './outbox.ts';
import { outboxReadScript, parseOutboxRead } from './prework.ts';
import type { BoxProvider } from './provider.ts';
import { redact } from './secrets.ts';

export type PaneAgentState = 'working' | 'blocked' | 'idle' | 'unknown';

export interface BridgeDeps {
  deliver(route: string, paneId: string, body: Record<string, unknown>): Promise<void>;
  reportState(paneId: string, state: PaneAgentState): Promise<void>;
  offsets?: { load(boxId: string): number; save(boxId: string, offset: number): void };
  now?: () => number;
  pollMs?: number;
  idleCheckMs?: number;
  leaseTtlSec?: number;
}

interface Tracked {
  boxId: string;
  paneId: string;
  offset: number;
  state: PaneAgentState;
  lastReadAt: number;
  lastIdleCheckAt: number;
  leasedUntil: number;
  busy: boolean;
}

export const LEASE_TASK = 'shephrd-turn';

export class CloudBridge {
  private readonly provider: BoxProvider;
  private readonly deps: BridgeDeps;
  private readonly boxes = new Map<string, Tracked>();
  private readonly dedupe = new OutboxDedupe();
  private timer: NodeJS.Timeout | null = null;

  constructor(provider: BoxProvider, deps: BridgeDeps) {
    this.provider = provider;
    this.deps = deps;
  }

  private now() {
    return this.deps.now?.() ?? Date.now();
  }

  /** Start watching a box. A new Session starts `working`: its first turn is the brief. */
  track(boxId: string, paneId: string, state: PaneAgentState = 'working') {
    if (this.boxes.has(boxId)) return;
    this.boxes.set(boxId, { boxId, paneId, offset: this.deps.offsets?.load(boxId) ?? 0, state, lastReadAt: 0, lastIdleCheckAt: 0, leasedUntil: 0, busy: false });
  }

  untrack(boxId: string) {
    this.boxes.delete(boxId);
    this.dedupe.forget(boxId);
  }

  tracked(): { boxId: string; paneId: string; state: PaneAgentState }[] {
    return [...this.boxes.values()].map(({ boxId, paneId, state }) => ({ boxId, paneId, state }));
  }

  stateOf(paneId: string): PaneAgentState | null {
    for (const t of this.boxes.values()) if (t.paneId === paneId) return t.state;
    return null;
  }

  /** You or the Workspace agent sent this pane something: poll it as working from now. */
  markWorking(paneId: string) {
    for (const t of this.boxes.values()) if (t.paneId === paneId && t.state !== 'working') t.state = 'working';
  }

  start() {
    if (this.timer) return;
    this.timer = setInterval(() => void this.tick(), this.deps.pollMs ?? 3000);
    this.timer.unref?.();
  }

  stop() {
    if (this.timer) clearInterval(this.timer);
    this.timer = null;
  }

  /** One pass over every box. Exposed for tests; the timer calls it. */
  async tick(): Promise<void> {
    await Promise.all([...this.boxes.values()].map((t) => this.tickOne(t)));
  }

  private async tickOne(t: Tracked) {
    if (t.busy) return;
    t.busy = true;
    try {
      const now = this.now();
      if (t.state === 'idle' || t.state === 'unknown') {
        if (now - t.lastIdleCheckAt < (this.deps.idleCheckMs ?? 30_000)) return;
        t.lastIdleCheckAt = now;
        const list = await this.provider.list({ shephrd: '1' }).catch(() => null);
        if (!list) return;
        const box = list.find((b) => b.id === t.boxId);
        if (!box) {
          // Not in the list: the box is gone (deleted, or its backstop fired).
          if (t.state !== 'unknown') await this.setState(t, 'unknown');
          return;
        }
        if (box.state !== 'running') return;
      }
      await this.read(t);
      if (t.state === 'working' || t.state === 'blocked') await this.holdLease(t);
      else if (t.leasedUntil) await this.dropLease(t);
    } catch (err) {
      console.error(`[cloud] bridge ${t.boxId}:`, redact((err as Error).message));
    } finally {
      t.busy = false;
    }
  }

  /** Read and deliver everything new in the box's outbox. */
  async read(t: Tracked) {
    const out = await this.provider.exec(t.boxId, outboxReadScript(t.offset), { timeoutMs: 30_000 });
    t.lastReadAt = this.now();
    if (out.code !== 0) return;
    const r = parseOutboxRead(out.stdout);
    if (!r) return;
    // The file is shorter than our offset: it was truncated (a re-run prework). Start over; dedupe stops repeats.
    if (r.size < t.offset) {
      t.offset = 0;
      this.deps.offsets?.save(t.boxId, 0);
      return;
    }
    const parsed = parseOutboxChunk(r.chunk);
    if (parsed.rejected) console.error(`[cloud] ${t.boxId}: ignored ${parsed.rejected} outbox line(s) that weren't valid entries`);
    for (const e of parsed.entries) {
      if (!this.dedupe.admit(t.boxId, e.id)) continue;
      await this.deliverEntry(t, e);
    }
    if (parsed.consumed) {
      t.offset += parsed.consumed;
      this.deps.offsets?.save(t.boxId, t.offset);
    }
  }

  private async deliverEntry(t: Tracked, e: OutboxEntry) {
    let body = e.body;
    if (isStale(e, this.now()) && typeof body.summary === 'string') {
      body = { ...body, summary: `(written ${new Date(e.ts).toISOString()}, delivered late) ${body.summary}` };
    }
    try {
      await this.deps.deliver(OUTBOX_ROUTES[e.kind], t.paneId, body);
    } catch (err) {
      console.error(`[cloud] ${t.boxId}: delivering a ${e.kind} failed:`, redact((err as Error).message));
    }
    if (e.kind === 'hook') {
      const next = stateForHook(body.event);
      if (next && next !== t.state) await this.setState(t, next);
    }
  }

  private async setState(t: Tracked, state: PaneAgentState) {
    t.state = state;
    await this.deps.reportState(t.paneId, state).catch((err) => console.error(`[cloud] report state ${t.paneId}:`, (err as Error).message));
    if (state === 'idle' || state === 'unknown') await this.dropLease(t);
  }

  private async holdLease(t: Tracked) {
    const ttl = this.deps.leaseTtlSec ?? 180;
    // Renew at half-life.
    if (t.leasedUntil - this.now() > (ttl * 1000) / 2) return;
    await this.provider.lease(t.boxId, LEASE_TASK, ttl);
    t.leasedUntil = this.now() + ttl * 1000;
  }

  private async dropLease(t: Tracked) {
    if (!t.leasedUntil) return;
    t.leasedUntil = 0;
    await this.provider.releaseLease(t.boxId, LEASE_TASK).catch(() => {});
  }
}
