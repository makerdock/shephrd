/**
 * The cloud return channel's wire types: what a cloud Session's box writes to its outbox (`CloudCall`) and what the
 * server writes back into the box's inbox (`CloudReply`). The server's side is `server/src/cloud/{outbox,calls,bridge}.ts`;
 * the box's side is the plugin's `plugins/claude-code/mcp/cloud-call.mjs`, which can't import TypeScript, so it mirrors
 * `OUTBOX_PROTOCOL_VERSION` (a test checks they match). The Mac never decodes these: no Swift mirror.
 */

/**
 * Bumped when a line's or a reply's shape changes. A `call` line with another `v` is answered with an error reply
 * instead of being run, so an old box image fails loudly rather than half-working.
 */
export const OUTBOX_PROTOCOL_VERSION = 1;

/** One MCP tool call from the box: one line of `~/.shephrd/outbox.jsonl`. The tool name alone picks the route. */
export interface CloudCall {
  /** `<ms>-<random>`, letters, digits, `_` and `-` only; also the inbox file's name. */
  id: string;
  v: number;
  ts: number;
  kind: 'call';
  /** An MCP tool name (`recall`, `read_agent`, …). Unknown tools get an error reply. */
  tool: string;
  /** The tool's arguments, as the model sent them. Untrusted: every string is length-capped server-side. */
  args: Record<string, unknown>;
}

/** The answer, written atomically to `~/.shephrd/inbox/<id>.json` in the box. */
export interface CloudReply {
  id: string;
  v: number;
  /** True when the route answered 2xx. */
  ok: boolean;
  /** The route's HTTP status (400 for args the server refused, 413 for an oversize reply, 501 for a tool not yet available). */
  status: number;
  /** The route's JSON body, when `ok`. */
  result?: unknown;
  /** Why not, when not `ok`. */
  error?: string;
}
