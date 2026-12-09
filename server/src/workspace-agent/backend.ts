import type { LiveTextUpdate } from './live-text.ts';

/** One MCP server as a harness reports it: the `init` handshake's server list, or the SDK's `mcpServerStatus()`. Names only. */
export interface LiveMcp {
  name: string;
  status: string;
  /** `sdk`, `plugin`, or a config scope (`user`, `project`, `local`, `claudeai`, `dynamic`…). */
  source?: string;
}

/** The live parts of a harness init handshake the agent keeps. No configs, URLs or paths go further than `plugins`. */
export interface LiveInit {
  mcpServers: LiveMcp[];
  skills: string[];
  plugins: { name: string; version?: string }[];
  pluginErrors: { plugin: string; type: string; message: string }[];
}

/**
 * The backend interface a Workspace agent's harness driver implements (docs/plans/orchestrator-harness.md):
 * the agent keeps everything harness-agnostic (state machine, approvals, queue counting, idle timer, the tools,
 * the context builder) and delegates exactly these operations. `SdkBackend` (sdk-backend.ts) is the embedded
 * Claude Agent SDK; `AcpxBackend` drives Codex or Devin through acpx; `EveBackend` (eve-backend.ts) runs Vercel eve. The setting picks one at `start()`,
 * so a switch lands on the agent's next (re)start, like the endpoint setting.
 *
 * Message semantics the backends interpret: `pushUser` is the user's own message (it should cut in as soon as
 * politeness allows — the SDK's `next` priority); `pushSystem` is a batch of Session reports or a reminder
 * (`later`: it never cuts into the user's turn). The acpx backend has only turn-boundary delivery and batches
 * both; the priority distinction is lost there, accepted in the plan.
 */
export interface AgentBackend {
  readonly kind: 'sdk' | 'acpx' | 'eve';
  /**
   * False on acpx and eve: an attached image reaches the model as its file path in the message (`send()` in agent.ts);
   * eve's `read_file` can open it for a vision model. Only the SDK path gets image blocks or a described fallback.
   */
  readonly supportsImages: boolean;
  /** Launch or resume the harness. Messages pushed right after must be accepted synchronously. */
  start(): void;
  /** One user message. Non-string content (image blocks) only ever reaches a backend with supportsImages. */
  pushUser(content: BackendUserContent): void;
  /** One tagged system message (`[report]` / `[reminder]`), already built and redacted. */
  pushSystem(text: string): void;
  interrupt(): Promise<void>;
  /** Cooperative shutdown; the session persists and resumes on the next message. */
  close(): void;
  /** Fresher MCP server statuses after a turn (the SDK's `mcpServerStatus()`); null where there is no equivalent. */
  probeMcp?(): Promise<LiveMcp[] | null>;
}

/**
 * What a backend reports back. `init` is optional (the acpx backend has no harness capabilities handshake);
 * everything else maps onto the agent's state machine exactly as the SDK consume loop drove it.
 */
export interface BackendEvents {
  /** The harness session is up: its id, for the ledger and the state. */
  sessionReady(sessionId: string): void;
  /** The live parts of the harness's init handshake (MCP servers, skills, plugins) — SDK only. */
  init?(live: LiveInit): void;
  /** Mid-turn noise (an assistant or tool message): the agent is visibly working. */
  turnActivity(): void;
  /**
   * A reply's text so far, while it streams (live-text.ts): the SDK backend only. The finished text still reaches the
   * chat through the transcript; this only shows it sooner. `sessionId` is the harness session it belongs to.
   */
  partialText?(sessionId: string, update: LiveTextUpdate): void;
  /**
   * The chat's source (eve's event stream) has news: a text delta, a tool call starting or settling. The agent reads it
   * at once instead of at the next 1.5 s poll, so eve's replies and tool steps appear as they happen.
   */
  chatChanged?(): void;
  /** One turn ended; `errorDetail` null on success. The agent counts one queued message down. */
  turnEnded(errorDetail: string | null): void;
  /** The harness process exited cleanly (idle shutdown or close()); the session resumes on the next message. */
  processEnded(): void;
  /** The harness died or the turn stream broke. */
  failed(error: Error): void;
}

/**
 * One user message's content as the agent hands it down: plain text, or text plus image blocks when the backend
 * and the model both see images. The blocks are the Claude content-block shape; only the SDK backend ever
 * receives them (`supportsImages`), so they stay typed loosely here.
 */
// eslint-disable-next-line @typescript-eslint/no-explicit-any
export type BackendUserContent = string | any[];
