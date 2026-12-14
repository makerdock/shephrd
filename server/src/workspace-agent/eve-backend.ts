import { afterRestart } from '../transcripts/eve.ts';
import type { AgentBackend, BackendEvents, BackendUserContent } from './backend.ts';

/**
 * The eve backend: a Workspace agent on Vercel eve (eve-agent/), run by the server (server/src/eve/runtime.ts), on any
 * OpenAI-compatible model (SubQ by default). eve owns the loop, durable sessions, compaction, file memory and retries;
 * shephrd keeps everything harness-agnostic (state machine, tools, context, cards, the ledger).
 *
 * - **One eve session per Workspace**, its id saved in the ledger like the other drivers'. It is durable in eve's own
 *   store, so it survives server and eve restarts and resumes with `attach`. A session eve no longer has (ended,
 *   stranded, or its store cleared) is replaced by a fresh one, once, and the message resent there.
 * - **Priorities map onto eve's turn policies**: your message `steer`s into a running turn (the SDK's `next`), a
 *   `[report]`/`[reminder]` batch `queue`s behind it (the SDK's `later`). So inputs do **not** settle in arrival order: a
 *   message steered into a turn settles with that turn, ahead of a report that was already waiting. eve settles every
 *   delivery by itself, and names the turn that answered it, so each `turnEnded` carries its input's id and that turn's
 *   reply. A steer that arrives as the turn ends begins a turn of its own instead.
 * - **Sends go out one at a time, in the order they were pushed**, each waiting for the one before to be accepted by eve
 *   (not for it to settle, or nothing could steer).
 * - **The `<shephrd-context>` block is prepended** to each message, as on acpx; the chat strips it
 *   (transcripts/eve.ts).
 * - **The chat is read from eve's event stream** (transcripts/eve.ts), not a synthesized JSONL. This backend only
 *   reports state: activity while a delivery streams, one `turnEnded` per message when it settles, and whether your
 *   message joined a running turn (`inputJoined`).
 * - Tools, instructions and the Workspace folder are fetched by the eve app from shephrd over loopback
 *   (`/agent/tools`, `/agent/eve/context`); nothing is passed per message.
 */

/** The parts of eve's client this backend uses: small, so tests can fake them. */
export interface EveDelivery {
  /** eve's id for the message, as its events name it. */
  readonly deliveryId?: string;
  /** The session's events from this delivery's admission to its settling, other deliveries' included. */
  stream(options?: { signal?: AbortSignal }): AsyncIterable<{ type: string; data?: unknown }>;
  /** `reply` is the text of the turn that answered this delivery. */
  result(options?: { signal?: AbortSignal }): Promise<{ status: string; reply?: string; error?: { message: string; code?: string } }>;
}
export interface EveSession {
  readonly id: string;
  send(message: string, options?: { turnPolicy?: 'steer' | 'queue'; signal?: AbortSignal }): Promise<EveDelivery>;
  /** Stops the running turn; with `turnId`, only if that is the one running. */
  cancel(options?: { turnId?: string }): Promise<unknown>;
}
export interface EveClient {
  sessions: {
    create(): Promise<{ session: EveSession }>;
    attach(sessionId: string): EveSession;
  };
}
export interface EveRuntimeLike {
  ensure(): Promise<void>;
  client(workspaceId: string): EveClient;
  onExit(fn: (reason: string) => void): () => void;
}

export interface EveBackendOptions {
  /** The Workspace this agent serves; the key when `agentKey` is absent. */
  workspaceId?: string;
  /** The agent's own key when it has no Workspace (the Supervisor): what eve scopes its sessions by. */
  agentKey?: string;
  /** The ledger's eve session id for this Workspace, undefined for a fresh one. */
  resume: string | undefined;
  /** The `<shephrd-context>` block for one message (turn-context.ts). */
  contextForTurn: (promptText: string) => Promise<string>;
  runtime: EveRuntimeLike;
}

interface Queued {
  kind: 'user' | 'system';
  text: string;
  /** The agent's id for it, handed back in `turnEnded`. */
  id?: string;
  /** eve took it in (it runs, or waits for the running turn). */
  accepted?: boolean;
  /** The turn that read it, once one has. */
  turnId?: string;
}

/** How long a message waits for its context block: the sends behind it wait too, so it can't be forever. */
const CONTEXT_MS = 30_000;

/** Events that mean the agent is visibly working. */
const ACTIVITY = /^(content\.|call\.|model\.|turn\.started|task\.)/;
/** Events that change what the chat shows: text growing, a tool step starting or settling. */
const CHAT = /^(content\.|call\.|turn\.settled)/;

/** A send that failed because eve no longer has the session: answered by a fresh session. */
export function isGoneSession(err: unknown): boolean {
  const e = err as { name?: string; status?: number; code?: string; message?: string };
  return e?.name === 'SessionNotActiveError' || e?.name === 'ClientSessionStrandedError' || e?.status === 404 || e?.status === 410 || /session.*(not active|not found|ended|stranded)/i.test(e?.message ?? '');
}

export class EveBackend implements AgentBackend {
  readonly kind = 'eve' as const;
  // No image blocks: the message keeps the image's path, which eve's `read_file` can open for a vision model (backend.ts).
  readonly supportsImages = false;
  private readonly opts: EveBackendOptions;
  private readonly events: BackendEvents;
  private session: EveSession | null = null;
  private client: EveClient | null = null;
  private readonly pending: Queued[] = [];
  /** Handed to `deliver`, not settled yet. */
  private readonly inFlight = new Set<Queued>();
  /** The sends, one after another (`deliver`). Never rejects. */
  private sends: Promise<unknown> = Promise.resolve();
  private started = false;
  private closed = false;
  /** Why the eve process went, once it has: the agent was told its inputs are lost, so none may be sent any more. */
  private gone: string | null = null;
  private unsubscribe: (() => void) | null = null;

  constructor(opts: EveBackendOptions, events: BackendEvents) {
    this.opts = opts;
    this.events = events;
  }

  start() {
    if (this.started) return;
    this.started = true;
    void this.boot();
  }

  private async boot() {
    try {
      await this.opts.runtime.ensure();
      if (this.closed) return;
      this.unsubscribe = this.opts.runtime.onExit((reason) => this.lost(reason));
      this.client = this.opts.runtime.client(this.opts.agentKey ?? this.opts.workspaceId ?? '');
      this.session = this.opts.resume ? this.client.sessions.attach(this.opts.resume) : (await this.client.sessions.create()).session;
      if (this.closed) return;
      this.events.sessionReady(this.session.id);
      for (const q of this.pending.splice(0)) this.deliver(q);
    } catch (err) {
      if (!this.closed) {
        this.closed = true;
        this.events.failed(err as Error);
      }
    }
  }

  /** The eve process exited under a running backend: fail it, so the agent restarts it on the next message. */
  private lost(reason: string) {
    if (this.closed) return;
    this.closed = true;
    this.gone = reason;
    this.unsubscribe?.();
    this.events.failed(new Error(reason));
  }

  pushUser(content: BackendUserContent, id?: string) {
    const text = typeof content === 'string' ? content : content.filter((p) => p.type === 'text').map((p) => (p as { text: string }).text).join('\n');
    this.enqueue({ kind: 'user', id, text });
  }

  pushSystem(text: string, id?: string) {
    this.enqueue({ kind: 'system', id, text });
  }

  private enqueue(q: Queued) {
    if (this.session) this.deliver(q);
    else this.pending.push(q);
  }

  async interrupt() {
    await this.session?.cancel().catch(() => {});
  }

  close() {
    // eve's session is durable and idle between messages: nothing to shut down. A delivery in flight settles on its
    // own; its turnEnded still lands (it only adjusts the state machine), as on acpx.
    this.closed = true;
    this.unsubscribe?.();
    this.events.processEnded([...this.inFlight].flatMap((q) => q.id ?? []));
  }

  /** One message: sent in its turn, then followed on its own, so a later one can still steer the turn it began. */
  private deliver(q: Queued) {
    this.inFlight.add(q);
    const sent = this.sends.then(() => this.accept(q));
    this.sends = sent.catch(() => {});
    void this.follow(q, sent);
  }

  /** Sends one message; resolves once eve has accepted it. */
  private async accept(q: Queued): Promise<EveDelivery> {
    const context = await this.contextFor(q.text);
    if (this.gone) throw new Error(this.gone);
    const message = context ? `${context}\n\n${q.text}` : q.text;
    const turnPolicy = q.kind === 'user' ? 'steer' : 'queue';
    let delivery: EveDelivery;
    try {
      delivery = await this.session!.send(message, { turnPolicy });
    } catch (err) {
      if (!isGoneSession(err) || !this.client) throw err;
      // eve no longer has this session: start a fresh one (the ledger records it) and send there.
      this.session = (await this.client.sessions.create()).session;
      if (this.gone) throw new Error(this.gone);
      this.events.sessionReady(this.session.id);
      delivery = await this.session.send(message, { turnPolicy });
    }
    // Something is running or about to: this message joins its turn, unless that turn ends first (`track` corrects it).
    if (q.kind === 'user' && [...this.inFlight].some((other) => other.accepted)) this.joined(q, true);
    q.accepted = true;
    return delivery;
  }

  /** The context block, or none when it fails or takes too long. */
  private async contextFor(text: string): Promise<string> {
    let timer: NodeJS.Timeout | undefined;
    const late = new Promise<string>((resolve) => {
      timer = setTimeout(() => resolve(''), CONTEXT_MS);
    });
    try {
      return await Promise.race([this.opts.contextForTurn(text).catch(() => ''), late]);
    } finally {
      clearTimeout(timer);
    }
  }

  private joined(q: Queued, joined: boolean) {
    if (q.id) this.events.inputJoined?.(q.id, joined);
  }

  /**
   * Which turn read this message, from its own stream. `turn.started` names the delivery that began the turn
   * (`cause.deliveryId`); a message consumed by a turn it didn't begin joined it.
   */
  private track(q: Queued, deliveryId: string | undefined, ev: { type: string; data?: unknown }) {
    if (!deliveryId || (ev.type !== 'turn.started' && ev.type !== 'delivery.consumed')) return;
    const data = (ev.data ?? {}) as { turnId?: string; deliveryId?: string; cause?: { deliveryId?: string } };
    const began = ev.type === 'turn.started' && data.cause?.deliveryId === deliveryId;
    const read = ev.type === 'delivery.consumed' && data.deliveryId === deliveryId && q.turnId !== data.turnId;
    if (!began && !read) return;
    q.turnId = data.turnId;
    if (q.kind === 'user') this.joined(q, !began);
  }

  /** One message from its send to its settling: exactly one `turnEnded`, whatever happens. */
  private async follow(q: Queued, sent: Promise<EveDelivery>) {
    let errorDetail: string | null = null;
    let reply: string | null = null;
    try {
      const delivery = await sent;
      for await (const ev of delivery.stream()) {
        this.track(q, delivery.deliveryId, ev);
        if (ACTIVITY.test(ev.type)) this.events.turnActivity();
        if (CHAT.test(ev.type)) this.events.chatChanged?.();
      }
      const result = await delivery.result();
      reply = afterRestart(result.reply ?? '').trim() || null;
      if (result.status === 'failed') errorDetail = result.error?.message ?? 'The turn failed';
      else if (result.status === 'awaiting-input') {
        // Nothing here asks eve for input (shephrd's own cards do that); don't leave a turn hanging on one. Only that turn:
        // every message in it settles this way and cancels, and by the second one the next turn may be running.
        errorDetail = 'The agent asked for input (shown above) and the turn was cancelled; answer it in the chat.';
        await this.session!.cancel(q.turnId ? { turnId: q.turnId } : undefined).catch(() => {});
      }
    } catch (err) {
      errorDetail = (err as Error).message;
    }
    this.inFlight.delete(q);
    this.events.turnEnded(errorDetail, q.id ? { id: q.id, reply } : undefined);
  }
}
