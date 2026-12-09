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
 *   `[report]`/`[reminder]` batch `queue`s behind it (the SDK's `later`).
 * - **The `<shephrd-context>` block is prepended** to each message, as on acpx; the chat strips it
 *   (transcripts/eve.ts).
 * - **The chat is read from eve's event stream** (transcripts/eve.ts), not a synthesized JSONL. This backend only
 *   reports state: activity while a delivery streams, one `turnEnded` per message when it settles.
 * - Tools, instructions and the Workspace folder are fetched by the eve app from shephrd over loopback
 *   (`/agent/tools`, `/agent/eve/context`); nothing is passed per message.
 */

/** The parts of eve's client this backend uses: small, so tests can fake them. */
export interface EveDelivery {
  stream(options?: { signal?: AbortSignal }): AsyncIterable<{ type: string }>;
  result(options?: { signal?: AbortSignal }): Promise<{ status: string; error?: { message: string; code?: string } }>;
}
export interface EveSession {
  readonly id: string;
  send(message: string, options?: { turnPolicy?: 'steer' | 'queue'; signal?: AbortSignal }): Promise<EveDelivery>;
  cancel(): Promise<unknown>;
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
}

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
  // Image blocks are described by the cheap model and flattened into the text, as on acpx.
  readonly supportsImages = false;
  private readonly opts: EveBackendOptions;
  private readonly events: BackendEvents;
  private session: EveSession | null = null;
  private client: EveClient | null = null;
  private readonly pending: Queued[] = [];
  private started = false;
  private closed = false;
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
      for (const q of this.pending.splice(0)) void this.deliver(q);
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
    this.unsubscribe?.();
    this.events.failed(new Error(reason));
  }

  pushUser(content: BackendUserContent) {
    const text = typeof content === 'string' ? content : content.filter((p) => p.type === 'text').map((p) => (p as { text: string }).text).join('\n');
    this.enqueue({ kind: 'user', text });
  }

  pushSystem(text: string) {
    this.enqueue({ kind: 'system', text });
  }

  private enqueue(q: Queued) {
    if (this.session) void this.deliver(q);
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
    this.events.processEnded();
  }

  /** One message, start to settle: exactly one `turnEnded`, whatever happens. */
  private async deliver(q: Queued) {
    let errorDetail: string | null = null;
    try {
      const context = await this.opts.contextForTurn(q.text).catch(() => '');
      const message = context ? `${context}\n\n${q.text}` : q.text;
      const policy = q.kind === 'user' ? 'steer' : 'queue';
      let delivery: EveDelivery;
      try {
        delivery = await this.session!.send(message, { turnPolicy: policy });
      } catch (err) {
        if (!isGoneSession(err) || !this.client) throw err;
        // eve no longer has this session: start a fresh one (the ledger records it) and send there.
        this.session = (await this.client.sessions.create()).session;
        this.events.sessionReady(this.session.id);
        delivery = await this.session.send(message, { turnPolicy: policy });
      }
      for await (const ev of delivery.stream()) {
        if (ACTIVITY.test(ev.type)) this.events.turnActivity();
        if (CHAT.test(ev.type)) this.events.chatChanged?.();
      }
      const result = await delivery.result();
      if (result.status === 'failed') errorDetail = result.error?.message ?? 'The turn failed';
      else if (result.status === 'awaiting-input') {
        // Nothing here asks eve for input (shephrd's own cards do that); don't leave a turn hanging on one.
        errorDetail = 'The agent asked for input (shown above) and the turn was cancelled; answer it in the chat.';
        await this.session!.cancel().catch(() => {});
      }
    } catch (err) {
      errorDetail = (err as Error).message;
    }
    this.events.turnEnded(errorDetail);
  }
}
