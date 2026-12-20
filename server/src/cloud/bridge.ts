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
 *
 * Calls (the return channel): a `call` entry is an MCP tool call. `calls.ts` maps its tool name to one fixed route,
 * the route runs on loopback as the mirror pane, and the reply (`CloudReply`) is written into the box at
 * `~/.shephrd/inbox/<id>.json` (`writeInbox`), where the plugin is waiting. Per pass, calls run before hook and report
 * events, so a backlog of hook lines can't hold a reply up, and every reply of a pass goes back in one exec. A box with
 * a call open (a reply not yet written, a handler still running) or one seen in the last `hotMs` (10 s), or with more
 * outbox left to read, is polled every `fastPollMs` (1 s) instead of every `pollMs` (3 s).
 *
 * At most once per id: the offset is saved past a chunk **before** anything in it runs, and the in-memory dedupe stops
 * a re-written line, so a restart never re-runs a call (its plugin gets `pending` instead).
 */
import { type CloudReply, OUTBOX_PROTOCOL_VERSION } from '@shephrd/shared';
import { type CallContext, type Loopback, CLOUD_CALLS, runCall } from './calls.ts';
import { type CallEntry, type EventEntry, OUTBOX_ROUTES, OutboxDedupe, type OutboxEntry, isStale, parseOutboxChunk, stateForHook } from './outbox.ts';
import { inboxWriteScript, outboxReadScript, parseOutboxRead } from './prework.ts';
import type { BoxProvider } from './provider.ts';
import { redact } from './secrets.ts';

const LOG_EVERY_MS = 10 * 60_000;

export type PaneAgentState = 'working' | 'blocked' | 'idle' | 'unknown';

export interface BridgeDeps {
  /** A request to this server's own API as the mirror pane (`session.ts` `loopback`). Hooks and calls both use it. */
  loopback: Loopback;
  reportState(paneId: string, state: PaneAgentState): Promise<void>;
  offsets?: { load(boxId: string): number; save(boxId: string, offset: number): void };
  now?: () => number;
  pollMs?: number;
  /** The poll interval while a call is open or was just made (1 s). Also the timer's tick. */
  fastPollMs?: number;
  /** How long after a call the box stays on the fast poll (10 s): agents tend to chain tool calls. */
  hotMs?: number;
  idleCheckMs?: number;
  /** How long a working or blocked box may send no hook before its agent is checked for life (5 min). */
  quietProbeMs?: number;
  leaseTtlSec?: number;
  /** The first wait before retrying a delivery that threw (1 s, doubling). Tests set it small. */
  deliverBackoffMs?: number;
}

/** Write one reply into a box's inbox. Reusable for anything that answers a box (hooks' prompts later). */
export async function writeInbox(provider: BoxProvider, boxId: string, id: string, reply: CloudReply | Record<string, unknown>): Promise<boolean> {
  return writeReplies(provider, boxId, [{ id, json: JSON.stringify(reply) }]);
}

/** Write several replies in one exec. False when the box didn't confirm (the caller retries). */
export async function writeReplies(provider: BoxProvider, boxId: string, replies: { id: string; json: string }[]): Promise<boolean> {
  if (!replies.length) return true;
  const out = await provider.exec(boxId, inboxWriteScript(replies), { timeoutMs: 30_000 });
  return out.code === 0 && out.stdout.includes('SHEPHRD_INBOX_OK');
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
  /** Replies whose write failed, retried first next pass. */
  unsent: CloudReply[];
  /** Passes in a row a write failed; past `MAX_REPLY_RETRIES` the unsent replies are dropped (the plugin got `pending`). */
  unsentTries: number;
  /** Handler calls still running (detached from the pass). */
  running: number;
  /** Fast-poll until this time (a call was just seen, or the outbox has more to read). */
  hotUntil: number;
  /** Set once a version-mismatch line has been logged for this box. */
  warnedVersion: boolean;
  /** When the box last showed signs of a live turn: tracked, a hook delivered, or the pane was sent something. */
  lastSignalAt: number;
  lastProbeAt: number;
}

/** No hook for this long: check the agent is still there (a turn can run a long tool, so not sooner). */
const QUIET_PROBE_MS = 5 * 60_000;
export const AGENT_PROBE_SCRIPT = `if pgrep -f '[c]laude' >/dev/null 2>&1; then echo SHEPHRD_AGENT_ALIVE; else echo SHEPHRD_AGENT_GONE; fi`;
export const LEASE_TASK = 'shephrd-turn';
/** Passes a failed reply write is retried on (about 10 s on the fast poll). */
const MAX_REPLY_RETRIES = 10;
/** Tries to deliver one hook/event to this server's API (a timeout or reset is retried; an HTTP status is final). */
const DELIVER_ATTEMPTS = 3;
const DELIVER_BACKOFF_MS = 1000;
class HttpStatusError extends Error {}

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
    this.boxes.set(boxId, { boxId, paneId, offset: this.deps.offsets?.load(boxId) ?? 0, state, lastReadAt: 0, lastIdleCheckAt: 0, leasedUntil: 0, busy: false, unsent: [], unsentTries: 0, running: 0, hotUntil: 0, warnedVersion: false, lastSignalAt: this.now(), lastProbeAt: 0 });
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
    for (const t of this.boxes.values()) if (t.paneId === paneId) {
        t.lastSignalAt = this.now();
        if (t.state !== 'working') t.state = 'working';
      }
  }

  start() {
    if (this.timer) return;
    this.timer = setInterval(() => void this.pulse(), this.deps.fastPollMs ?? 1000);
    this.timer.unref?.();
  }

  /** True while the box has a call open or just made one: it is read every `fastPollMs`. */
  hot(boxId: string): boolean {
    const t = this.boxes.get(boxId);
    return !!t && (t.unsent.length > 0 || t.running > 0 || this.now() < t.hotUntil);
  }

  /** How often this box's outbox is read right now (ms). */
  pollIntervalFor(boxId: string): number {
    return this.hot(boxId) ? (this.deps.fastPollMs ?? 1000) : (this.deps.pollMs ?? 3000);
  }

  /** The timer's tick: read the boxes that are due (idle ones rate-limit themselves). Exposed for tests. */
  async pulse(): Promise<void> {
    const now = this.now();
    const due = [...this.boxes.values()].filter((t) => t.state === 'idle' || t.state === 'unknown' || now - t.lastReadAt >= this.pollIntervalFor(t.boxId));
    await Promise.all(due.map((t) => this.tickOne(t)));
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
      if ((t.state === 'working' || t.state === 'blocked') && (await this.probeDead(t))) return;
      await this.read(t);
      if (t.state === 'working' || t.state === 'blocked') await this.holdLease(t);
      else if (t.leasedUntil) await this.dropLease(t);
    } catch (err) {
      this.logFailure(t.boxId, redact((err as Error).message));
    } finally {
      t.busy = false;
    }
  }

  private loggedAt = new Map<string, Map<string, number>>();

  /** One line per box and message per `LOG_EVERY_MS`: a failure that repeats every tick (a missing credential) doesn't fill the journal. */
  logFailure(boxId: string, message: string) {
    const now = this.now();
    const seen = this.loggedAt.get(boxId) ?? new Map<string, number>();
    this.loggedAt.set(boxId, seen);
    const last = seen.get(message);
    if (last !== undefined && now - last < LOG_EVERY_MS) return;
    seen.set(message, now);
    console.error(`[cloud] bridge ${boxId}:`, message);
  }

  /**
   * A turn that never got its Stop (the agent was killed, the box paused or deleted) would stay `working` forever, and
   * the lease would keep the box awake. After `quietProbeMs` without a hook, ask whether the agent can still be
   * working: box gone → `unknown`; stopped (or paused, for a working one) → `idle`; running with no claude process → `idle`.
   * A probe that can't tell (the list or exec failed) changes nothing. True when it changed the state.
   */
  private async probeDead(t: Tracked): Promise<boolean> {
    const now = this.now();
    const quiet = this.deps.quietProbeMs ?? QUIET_PROBE_MS;
    if (now - t.lastSignalAt < quiet || now - t.lastProbeAt < Math.min(quiet, 60_000)) return false;
    t.lastProbeAt = now;
    const list = await this.provider.list({ shephrd: '1' }).catch(() => null);
    if (!list) return false;
    const box = list.find((b) => b.id === t.boxId);
    if (!box) {
      await this.setState(t, 'unknown');
      return true;
    }
    if (box.state === 'stopped' || (box.state === 'paused' && t.state === 'working')) {
      await this.setState(t, 'idle');
      return true;
    }
    if (box.state !== 'running') return false;
    const out = await this.provider.exec(t.boxId, AGENT_PROBE_SCRIPT, { timeoutMs: 20_000 }).catch(() => null);
    if (!out || out.code !== 0 || !out.stdout.includes('SHEPHRD_AGENT_')) return false;
    if (out.stdout.includes('SHEPHRD_AGENT_ALIVE')) return false;
    await this.setState(t, 'idle');
    return true;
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
    // Saved before anything runs: a crash mid-chunk loses these entries rather than running a call twice.
    if (parsed.consumed) {
      t.offset += parsed.consumed;
      this.deps.offsets?.save(t.boxId, t.offset);
    }
    // More left than one read takes: come back on the fast poll.
    if (r.size > t.offset) t.hotUntil = Math.max(t.hotUntil, this.now() + (this.deps.fastPollMs ?? 1000));
    await this.processEntries(t, parsed.entries);
  }

  /**
   * Entries pushed straight to `POST /api/ingest/outbox` (ingest.ts) instead of waiting for the poll: already
   * validated by the exact `readEntry` the poll uses, they run through the same dedupe, so a line that arrives both
   * ways is delivered once. Returns the counts the ingest endpoint answers. `null` when this box isn't tracked here:
   * a box may only push as itself, and "itself" is what the bridge already tracks, never an id the caller made up.
   */
  async acceptPush(boxId: string, entries: OutboxEntry[]): Promise<{ accepted: number; duplicate: number } | null> {
    const t = this.boxes.get(boxId);
    if (!t) return null;
    // Counted before processing (which admits): already-delivered ids, and repeats within this one push, are duplicates.
    const inPush = new Set<string>();
    let duplicate = 0;
    for (const e of entries) {
      if (inPush.has(e.id) || !this.dedupe.peek(boxId, e.id)) duplicate++;
      inPush.add(e.id);
    }
    await this.processEntries(t, entries);
    return { accepted: entries.length - duplicate, duplicate };
  }

  /** Deliver fresh entries once: the dedupe filter, calls before events, replies back in one write. Shared by the poll and the push. */
  private async processEntries(t: Tracked, allEntries: OutboxEntry[]): Promise<void> {
    const fresh = allEntries.filter((e) => this.dedupe.admit(t.boxId, e.id));
    const calls = fresh.filter((e): e is CallEntry => e.kind === 'call');
    const events = fresh.filter((e): e is EventEntry => e.kind !== 'call');
    // Calls first, so their replies don't wait behind a backlog of hook lines.
    const replies = [...t.unsent];
    t.unsent = [];
    for (const e of calls) {
      t.hotUntil = this.now() + (this.deps.hotMs ?? 10_000);
      if (e.refused && e.v !== OUTBOX_PROTOCOL_VERSION) this.warnVersion(t, e.v);
      const spec = Object.hasOwn(CLOUD_CALLS, e.tool) && !e.refused ? CLOUD_CALLS[e.tool] : undefined;
      if (spec?.handler) {
        // A handler may wait on the user for minutes: it runs beside the passes and writes its own reply.
        t.running++;
        void runCall(this.stale(e), this.ctx(t))
          .then(async (reply) => {
            if (!(await writeInbox(this.provider, t.boxId, reply.id, reply).catch(() => false))) t.unsent.push(reply);
          })
          .finally(() => t.running--);
        continue;
      }
      replies.push(await runCall(this.stale(e), this.ctx(t)));
    }
    if (replies.length) {
      const sent = await writeReplies(this.provider, t.boxId, replies.map((x) => ({ id: x.id, json: JSON.stringify(x) }))).catch((err) => {
        console.error(`[cloud] ${t.boxId}: writing ${replies.length} repl${replies.length === 1 ? 'y' : 'ies'}:`, redact((err as Error).message));
        return false;
      });
      if (sent) t.unsentTries = 0;
      else if (++t.unsentTries > MAX_REPLY_RETRIES) {
        console.error(`[cloud] ${t.boxId}: dropping ${replies.length} repl${replies.length === 1 ? 'y' : 'ies'} the box never took`);
        t.unsentTries = 0;
      } else t.unsent.push(...replies);
    }
    for (const e of events) await this.deliverEntry(t, e);
  }

  private ctx(t: Tracked): CallContext {
    return { paneId: t.paneId, boxId: t.boxId, provider: this.provider, loopback: this.deps.loopback };
  }

  /** A report the Mac slept through says so, so the Workspace agent doesn't take it for news. */
  private stale<E extends OutboxEntry>(e: E): E {
    if (!isStale(e, this.now())) return e;
    const late = (b: Record<string, unknown>) => (typeof b.summary === 'string' ? { ...b, summary: `(written ${new Date(e.ts).toISOString()}, delivered late) ${b.summary}` } : b);
    return e.kind === 'call' ? { ...e, args: late(e.args) } : { ...e, body: late(e.body) };
  }

  private warnVersion(t: Tracked, v: number | null) {
    if (t.warnedVersion) return;
    t.warnedVersion = true;
    console.error(`[cloud] ${t.boxId}: outbox protocol v${v ?? '?'} (Shephrd speaks v${OUTBOX_PROTOCOL_VERSION}); the box's shephrd plugin is out of date`);
  }

  private async deliverEntry(t: Tracked, e: EventEntry) {
    if (e.v !== null && e.v !== OUTBOX_PROTOCOL_VERSION) this.warnVersion(t, e.v);
    if (e.kind === 'report' || e.kind === 'plan') {
      // A plugin from before the `call` kind: run it as the same tool call, with no reply (nothing waits for one).
      const call: CallEntry = { id: e.id, ts: e.ts, kind: 'call', v: OUTBOX_PROTOCOL_VERSION, tool: e.kind === 'report' ? 'report_to_workspace' : 'report_plan', args: e.body, refused: null };
      const reply = await runCall(this.stale(call), this.ctx(t));
      if (!reply.ok) console.error(`[cloud] ${t.boxId}: delivering a ${e.kind} failed: HTTP ${reply.status}`);
      return;
    }
    const body = e.body;
    // A loopback call that throws (timeout, abort, reset) is retried a few times with backoff: a hook or event the
    // server was too busy to answer must not be lost. An HTTP error status is an answer, so it is not retried.
    for (let attempt = 1; ; attempt++) {
      try {
        const res = await this.deps.loopback({ method: 'POST', route: OUTBOX_ROUTES[e.kind], paneId: t.paneId, body, timeoutMs: 15_000 });
        if (res.status < 200 || res.status >= 300) throw new HttpStatusError(`${OUTBOX_ROUTES[e.kind]} → HTTP ${res.status}`);
        break;
      } catch (err) {
        if (!(err instanceof HttpStatusError) && attempt < DELIVER_ATTEMPTS) {
          await new Promise((r) => setTimeout(r, (this.deps.deliverBackoffMs ?? DELIVER_BACKOFF_MS) * 2 ** (attempt - 1)));
          continue;
        }
        console.error(`[cloud] ${t.boxId}: delivering a ${e.kind} failed${attempt > 1 ? ` after ${attempt} tries` : ''}:`, redact((err as Error).message));
        break;
      }
    }
    if (e.kind === 'hook') {
      t.lastSignalAt = this.now();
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
