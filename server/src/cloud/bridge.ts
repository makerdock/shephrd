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
 * The push channel (`channel.ts`): while a box is working or blocked it also has one long-lived relay process that sends
 * new outbox lines as they are written and takes replies on its stdin, so a call takes milliseconds, not two execs. It
 * changes when bytes arrive, not what happens to them:
 * - Poll and channel both go through `absorb`, which takes only the bytes past `offset`, saves the new offset and queues
 *   the entries in one synchronous step, so no byte is processed twice whichever arrives first. `drain` is the one
 *   consumer per box: calls first, then events in order.
 * - While it is healthy (a ping answered in the last 5 s) the poll drops to `channelPollMs` (30 s), a safety net. The
 *   moment it isn't, the poll is back at its usual pace, replies go by exec, and it is reopened with backoff.
 * - The channel never resets an offset. If it says the outbox shrank, the next exec read decides; if that disagrees, the
 *   channel is looking at another file and is dropped.
 * - It is closed when the box goes idle, so it neither wakes a box nor keeps one awake. `SHEPHRD_CLOUD_CHANNEL=0` turns
 *   it off.
 *
 * At most once per id: the offset is saved past a chunk **before** anything in it runs, and the in-memory dedupe stops
 * a re-written line, so a restart never re-runs a call (its plugin gets `pending` instead).
 */
import { type CloudReply, OUTBOX_PROTOCOL_VERSION } from '@shephrd/shared';
import { markAgentAlive, markAgentGone, probeAgent } from './agent-live.ts';
import { type CallContext, type Loopback, CLOUD_CALLS, runCall } from './calls.ts';
import { BoxChannel, type ChannelTimings, RELAY_COMMAND } from './channel.ts';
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
  /** A hook named the box-side path of the session's transcript (`transcript_path`): `cloud/transcript.ts` reads it over exec. */
  transcriptPath?(boxId: string, path: string): void;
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
  /** The poll interval while the push channel is healthy (30 s): a safety net, and what renews the lease. */
  channelPollMs?: number;
  /** The first wait before a channel that ended is reopened (2 s, doubling to 5 min). Tests set it small. */
  channelBackoffMs?: number;
  channelTimings?: Partial<ChannelTimings>;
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
  /** Lease calls, one after another, so a renewal and a release can't cross. */
  leaseOp: Promise<void>;
  busy: boolean;
  /** Entries admitted and not yet run. `drain` empties both, calls first. */
  calls: CallEntry[];
  events: EventEntry[];
  draining: Promise<void> | null;
  /** Counts offset resets: an exec read that began before one says nothing about the file now. */
  epoch: number;
  channel: BoxChannel | null;
  channelOpenedAt: number;
  channelFails: number;
  channelRetryAt: number;
  /** The channel said the outbox is shorter than the offset; the next exec read settles it. */
  channelShort: boolean;
  /** The channel's `seek` (its leave to send more) is held back until the event backlog shrinks. */
  seekOwed: boolean;
  /** The last pong showed bytes past the offset. Twice in a row with the same offset: read now. */
  behindAt: number;
  staleFrames: number;
  /** Exec reads in a row that found entries a healthy channel hadn't sent. */
  missed: number;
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
export const LEASE_TASK = 'shephrd-turn';
/** Passes a failed reply write is retried on (about 10 s on the fast poll). */
const MAX_REPLY_RETRIES = 10;
/** Tries to deliver one hook/event to this server's API (a timeout or reset is retried; an HTTP status is final). */
const DELIVER_ATTEMPTS = 3;
const DELIVER_BACKOFF_MS = 1000;
const CHANNEL_BACKOFF_MS = 2000;
const CHANNEL_BACKOFF_MAX_MS = 5 * 60_000;
/** A channel that lasted this long worked: its end doesn't count towards the backoff. */
const CHANNEL_PROVEN_MS = 60_000;
/** With this many entries waiting to run, a box's outbox is not read further until half are done. */
const MAX_QUEUED = 1000;
/** Frames in a row that moved nothing (one is normal: an exec read got there first). */
const MAX_STALE_FRAMES = 10;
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
    this.boxes.set(boxId, { boxId, paneId, offset: this.deps.offsets?.load(boxId) ?? 0, state, lastReadAt: 0, lastIdleCheckAt: 0, leasedUntil: 0, leaseOp: Promise.resolve(), busy: false, calls: [], events: [], draining: null, epoch: 0, channel: null, channelOpenedAt: 0, channelFails: 0, channelRetryAt: 0, channelShort: false, seekOwed: false, behindAt: -1, staleFrames: 0, missed: 0, unsent: [], unsentTries: 0, running: 0, hotUntil: 0, warnedVersion: false, lastSignalAt: this.now(), lastProbeAt: 0 });
  }

  untrack(boxId: string) {
    this.boxes.get(boxId)?.channel?.close();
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
        markAgentAlive(t.paneId);
        if (this.timer) this.ensureChannel(t);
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
    const t = this.boxes.get(boxId);
    if (t?.channel?.healthy() && !t.unsent.length) return this.deps.channelPollMs ?? 30_000;
    return this.hot(boxId) ? (this.deps.fastPollMs ?? 1000) : (this.deps.pollMs ?? 3000);
  }

  /** True while this box's push channel is up and answering. */
  channelUp(boxId: string): boolean {
    return this.boxes.get(boxId)?.channel?.healthy() ?? false;
  }

  /** The timer's tick: read the boxes that are due (idle ones rate-limit themselves). Exposed for tests. */
  async pulse(): Promise<void> {
    const now = this.now();
    for (const t of this.boxes.values()) this.ensureChannel(t);
    const due = [...this.boxes.values()].filter((t) => t.state === 'idle' || t.state === 'unknown' || now - t.lastReadAt >= this.pollIntervalFor(t.boxId));
    await Promise.all(due.map((t) => this.tickOne(t)));
  }

  stop() {
    if (this.timer) clearInterval(this.timer);
    this.timer = null;
    for (const t of this.boxes.values()) t.channel?.close();
  }

  /** One pass over every box. Exposed for tests; the timer calls it. */
  async tick(): Promise<void> {
    for (const t of this.boxes.values()) this.ensureChannel(t);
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
      await this.syncLease(t);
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
    // The same check `send_to_session` makes (agent-live.ts): Claude Code is the box terminal's foreground process.
    const life = await probeAgent(this.provider, t.boxId);
    if (life.state !== 'gone') return false;
    markAgentGone(t.paneId, life.evidence ?? 'Claude Code is not running in the box');
    await this.setState(t, 'idle');
    return true;
  }

  /** Open the box's push channel when it should have one: working or blocked, none yet, and past the backoff. */
  private ensureChannel(t: Tracked) {
    if (t.channel || !this.provider.openRelay || process.env.SHEPHRD_CLOUD_CHANNEL === '0') return;
    if ((t.state !== 'working' && t.state !== 'blocked') || performance.now() < t.channelRetryAt) return;
    t.channelOpenedAt = performance.now();
    t.channelShort = t.seekOwed = false;
    t.behindAt = -1;
    t.missed = t.staleFrames = 0;
    let up = false;
    try {
      const ch: BoxChannel = new BoxChannel(
        this.provider.openRelay(t.boxId, RELAY_COMMAND),
        {
          // A shorter outbox than we have read is another file (another user's home) or a truncated one: exec decides first.
          hello: (size) => {
            if (size < t.offset) return ch.fail('its outbox is shorter than what was already read');
            up = true;
            ch.seek(t.offset);
          },
          data: (from, size, chunk) => {
            const before = t.offset;
            this.absorb(t, from, size, chunk);
            t.staleFrames = t.offset === before ? t.staleFrames + 1 : 0;
            if (t.staleFrames > MAX_STALE_FRAMES) return ch.fail('it keeps sending what was already read');
            if (this.queued(t) > MAX_QUEUED) t.seekOwed = true;
            else ch.seek(t.offset);
            this.drainSoon(t);
          },
          short: () => {
            t.channelShort = true;
            t.lastReadAt = 0;
          },
          pong: (size) => {
            const behind = size > t.offset && !t.seekOwed ? t.offset : -1;
            if (behind >= 0 && behind === t.behindAt) t.lastReadAt = 0;
            t.behindAt = behind;
          },
          closed: (why) => {
            // It came up and was closed on purpose (the turn ended): it worked, so earlier failures no longer count.
            if (why === null && up) t.channelFails = 0;
            this.channelClosed(t, why);
          },
        },
        this.deps.channelTimings,
      );
      t.channel = ch;
    } catch (err) {
      this.channelClosed(t, (err as Error).message);
    }
  }

  private channelClosed(t: Tracked, why: string | null) {
    t.channel = null;
    if (why === null) return;
    if (performance.now() - t.channelOpenedAt > CHANNEL_PROVEN_MS) t.channelFails = 0;
    t.channelRetryAt = performance.now() + Math.min(CHANNEL_BACKOFF_MAX_MS, (this.deps.channelBackoffMs ?? CHANNEL_BACKOFF_MS) * 2 ** Math.min(t.channelFails++, 10));
    // Whatever it was carrying is still in the outbox: read it now.
    t.lastReadAt = 0;
    this.logFailure(t.boxId, `the push channel ended, polling instead: ${redact(why)}`);
  }

  /** Read the box's outbox over exec and deliver everything new. */
  async read(t: Tracked) {
    if (this.queued(t) > MAX_QUEUED) {
      // Normally still draining. If a delivery threw and ended the drain, this is what starts it again.
      this.drainSoon(t);
      return;
    }
    const from = t.offset;
    const epoch = t.epoch;
    const ch = t.channel?.healthy() ? t.channel : null;
    const out = await this.provider.exec(t.boxId, outboxReadScript(from), { timeoutMs: 30_000 });
    t.lastReadAt = this.now();
    if (out.code !== 0) return;
    const r = parseOutboxRead(out.stdout);
    if (!r || epoch !== t.epoch) return;
    if (r.size < from) {
      // The file is shorter than it was: it was truncated (a re-run prework). Start over; dedupe stops repeats.
      t.offset = 0;
      t.epoch++;
      t.channelShort = t.seekOwed = false;
      this.deps.offsets?.save(t.boxId, 0);
      t.channel?.seek(0);
      return;
    }
    if (t.channelShort) t.channel?.fail('it sees a shorter outbox than exec does');
    const fresh = this.absorb(t, from, r.size, Buffer.from(r.chunk));
    if (ch && ch === t.channel) {
      // One miss can be a line written as we read. Two in a row: it answers pings but doesn't follow the file.
      t.missed = fresh ? t.missed + 1 : 0;
      if (t.missed >= 2) ch.fail('it missed outbox lines');
    }
    // More left than one read takes: come back on the fast poll.
    if (r.size > t.offset) t.hotUntil = Math.max(t.hotUntil, this.now() + (this.deps.fastPollMs ?? 1000));
    // With the channel feeding the queue too, it may never be empty: don't hold the pass (and its lease renewal) for it.
    if (t.channel?.healthy()) this.drainSoon(t, t.unsent.splice(0));
    else await this.drain(t, t.unsent.splice(0));
  }

  /**
   * Take bytes of the outbox, `chunk` from byte `from`, wherever they came from: skip what was already taken, move and save
   * the offset, and queue the new entries. Synchronous, so two readers can't both take the same bytes. Returns how many
   * entries were new.
   */
  private absorb(t: Tracked, from: number, size: number, chunk: Buffer): number {
    // Bytes between the offset and `from` would be lost: ignore it (the channel is told the offset again).
    if (from > t.offset || size < t.offset) return 0;
    const rest = chunk.subarray(t.offset - from);
    const end = rest.lastIndexOf(10) + 1;
    if (!end) return 0;
    const parsed = parseOutboxChunk(rest.subarray(0, end).toString());
    if (parsed.rejected) this.logFailure(t.boxId, "ignored outbox lines that weren't valid entries");
    // Saved before anything runs: a crash mid-chunk loses these entries rather than running a call twice.
    t.offset += end;
    this.deps.offsets?.save(t.boxId, t.offset);
    const fresh = parsed.entries.filter((e) => this.dedupe.admit(t.boxId, e.id));
    for (const e of fresh) {
      if (e.kind === 'call') {
        t.calls.push(e);
        t.hotUntil = this.now() + (this.deps.hotMs ?? 10_000);
      } else t.events.push(e);
    }
    return fresh.length;
  }

  private queued = (t: Tracked) => t.calls.length + t.events.length;

  private drainSoon(t: Tracked, replies: CloudReply[] = []) {
    void this.drain(t, replies).catch((err) => this.logFailure(t.boxId, redact((err as Error).message)));
  }

  /** Run everything queued for a box, plus `replies` whose write failed before. One run at a time; a second caller joins it. */
  private async drain(t: Tracked, replies: CloudReply[] = []): Promise<void> {
    if (replies.length && t.draining) await this.sendReplies(t, replies.splice(0));
    while (t.draining) await t.draining;
    if (!replies.length && !t.calls.length && !t.events.length) return;
    t.draining = this.drainAll(t, replies);
    await t.draining;
  }

  private async drainAll(t: Tracked, replies: CloudReply[]) {
    try {
      for (;;) {
        // Calls first, so their replies don't wait behind a backlog of hook lines.
        if (replies.length || t.calls.length) await this.runCalls(t, t.calls.splice(0), replies.splice(0));
        else if (t.events.length) await this.deliverEntry(t, t.events.shift()!);
        else return;
        if (t.seekOwed && this.queued(t) <= MAX_QUEUED / 2) {
          t.seekOwed = false;
          t.channel?.seek(t.offset);
        }
      }
    } finally {
      // In the same step as the empty check above, so nothing queued in between is left behind.
      t.draining = null;
    }
  }

  private async runCalls(t: Tracked, calls: CallEntry[], replies: CloudReply[]) {
    const pushed: Promise<CloudReply | null>[] = [];
    for (const e of calls) {
      if (e.refused && e.v !== OUTBOX_PROTOCOL_VERSION) this.warnVersion(t, e.v);
      const spec = Object.hasOwn(CLOUD_CALLS, e.tool) && !e.refused ? CLOUD_CALLS[e.tool] : undefined;
      if (spec?.handler) {
        // A handler may wait on the user for minutes: it runs beside the passes and writes its own reply.
        t.running++;
        void runCall(this.stale(e), this.ctx(t))
          .then(async (reply) => {
            if (await this.push(t, reply)) return;
            if (!(await writeInbox(this.provider, t.boxId, reply.id, reply).catch(() => false))) t.unsent.push(reply);
          })
          .finally(() => t.running--);
        continue;
      }
      const reply = await runCall(this.stale(e), this.ctx(t));
      // Over the channel each reply leaves as soon as it is ready; what isn't confirmed goes in one exec below.
      if (t.channel?.healthy()) pushed.push(this.push(t, reply).then((ok) => (ok ? null : reply)));
      else replies.push(reply);
    }
    for (const left of await Promise.all(pushed)) if (left) replies.push(left);
    if (replies.length) await this.sendReplies(t, replies);
  }

  /** A reply over the push channel. False: not confirmed, use exec (a reply file written twice is swept by the plugin). */
  private push(t: Tracked, reply: CloudReply): Promise<boolean> {
    return t.channel?.put(reply.id, JSON.stringify(reply)) ?? Promise.resolve(false);
  }

  /** Replies over exec, in one write. Kept for the next pass when the box doesn't confirm. */
  private async sendReplies(t: Tracked, replies: CloudReply[]) {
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
      if (typeof body.transcript_path === 'string' && body.transcript_path) this.deps.transcriptPath?.(t.boxId, body.transcript_path);
      t.lastSignalAt = this.now();
      const next = stateForHook(body.event);
      if (next && next !== t.state) await this.setState(t, next);
    }
  }

  private async setState(t: Tracked, state: PaneAgentState) {
    t.state = state;
    if (state === 'working' || state === 'blocked') markAgentAlive(t.paneId);
    if (state === 'idle' || state === 'unknown') t.channel?.close();
    await this.deps.reportState(t.paneId, state).catch((err) => console.error(`[cloud] report state ${t.paneId}:`, (err as Error).message));
    if (state === 'idle' || state === 'unknown') await this.syncLease(t).catch(() => {});
  }

  /** Make the activity lease match the state: held while working or blocked, else released. */
  private syncLease(t: Tracked): Promise<void> {
    const op = t.leaseOp.then(() => (t.state === 'working' || t.state === 'blocked' ? this.holdLease(t) : this.dropLease(t)));
    t.leaseOp = op.catch(() => {});
    return op;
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
