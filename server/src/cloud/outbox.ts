/**
 * The cloud outbox: how a box talks back without ever connecting to the Mac.
 *
 * In a cloud Session the shephrd plugin (`SHEPHRD_CLOUD=1`) appends one JSON object per line to `~/.shephrd/outbox.jsonl`
 * instead of calling 127.0.0.1. The bridge (`bridge.ts`) reads the file from a byte offset over the provider's exec and
 * hands every new entry to the existing handlers. Pure: no I/O here, so the parser and the dedupe are unit-tested.
 *
 * Everything in the file is written by an agent that runs with bypassed permissions, so it is data, never instructions:
 * only three kinds are accepted, each mapped to one fixed local route, and every string is length-capped.
 * A fourth kind, `call` (`CloudCall` in `@shephrd/shared`), carries an MCP tool call: the **tool name** alone picks the
 * route, from the server-side allowlist in `calls.ts`; a call line that names anything else (a route, a method, a
 * header) is refused with an error reply, and so is one from another protocol version.
 */
import { OUTBOX_PROTOCOL_VERSION } from '@shephrd/shared';

/** Where the plugin writes, relative to the box user's home. Mirrored in `plugins/claude-code` (`OUTBOX`). */
export const OUTBOX_PATH = '.shephrd/outbox.jsonl';

/** What the bridge accepts. `report` / `plan` are the MCP tools; `hook` is a Claude Code hook event. */
export type OutboxKind = 'report' | 'plan' | 'hook' | 'call';
/** The kinds with a body and no reply. `report` / `plan` are what plugins before the `call` kind wrote; they run as calls. */
export type EventKind = Exclude<OutboxKind, 'call'>;

export interface EventEntry {
  /** Unique per entry (the plugin writes `<ms>-<random>`); the dedupe key. */
  id: string;
  ts: number;
  kind: EventKind;
  body: Record<string, unknown>;
  /** The line's protocol version; null when it has none (plugins before `v`). */
  v: number | null;
}

/** A tool call (`CloudCall`). `refused` is set when the line is well-formed enough to answer but must not run. */
export interface CallEntry {
  id: string;
  ts: number;
  kind: 'call';
  v: number;
  tool: string;
  args: Record<string, unknown>;
  refused: string | null;
}

export type OutboxEntry = EventEntry | CallEntry;

/** The fixed local route per kind. The box can't name a route. `report` / `plan` run through `calls.ts`, which reads these. */
export const OUTBOX_ROUTES: Record<EventKind, string> = {
  report: '/api/mcp/report',
  plan: '/api/mcp/plan',
  hook: '/api/hooks/claude',
};

const KINDS = new Set<OutboxKind>(['report', 'plan', 'hook', 'call']);
/** A line longer than this is dropped whole: nothing the plugin writes comes close (a plan is the biggest). */
export const MAX_LINE_BYTES = 64 * 1024;

export interface ParsedChunk {
  entries: OutboxEntry[];
  /** Bytes consumed: complete lines only. A trailing partial line waits for the next read. */
  consumed: number;
  /** Lines that weren't valid entries, for the log (count only, never their text). */
  rejected: number;
}

/**
 * Parse a chunk read from `offset`. Only complete (newline-terminated) lines are consumed, so a line the plugin is still
 * writing is read again next time instead of being lost or half-parsed.
 */
export function parseOutboxChunk(chunk: string): ParsedChunk {
  const entries: OutboxEntry[] = [];
  let rejected = 0;
  const end = chunk.lastIndexOf('\n');
  if (end < 0) return { entries, consumed: 0, rejected };
  const complete = chunk.slice(0, end + 1);
  for (const line of complete.split('\n')) {
    if (!line.trim()) continue;
    const e = Buffer.byteLength(line) > MAX_LINE_BYTES ? null : readEntry(line);
    if (e) entries.push(e);
    else rejected++;
  }
  return { entries, consumed: Buffer.byteLength(complete), rejected };
}

/** One line → an entry, or null when it isn't one we accept. */
export function readEntry(line: string): OutboxEntry | null {
  let raw: unknown;
  try {
    raw = JSON.parse(line);
  } catch {
    return null;
  }
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null;
  const r = raw as Record<string, unknown>;
  if (typeof r.id !== 'string' || !/^[\w.:-]{1,80}$/.test(r.id)) return null;
  if (typeof r.kind !== 'string' || !KINDS.has(r.kind as OutboxKind)) return null;
  const ts = typeof r.ts === 'number' && Number.isFinite(r.ts) ? r.ts : 0;
  if (r.kind === 'call') return readCall(r, ts);
  if (!r.body || typeof r.body !== 'object' || Array.isArray(r.body)) return null;
  const v = typeof r.v === 'number' && Number.isFinite(r.v) ? r.v : null;
  return { id: r.id, ts, kind: r.kind as EventKind, body: r.body as Record<string, unknown>, v };
}

/** A call's id is also its inbox file name: letters, digits, `_` and `-` only. */
export const CALL_ID_RE = /^[A-Za-z0-9_-]{1,80}$/;
const TOOL_RE = /^[a-z][a-z0-9_]{0,63}$/;
/** Everything a call line may hold. Anything else (`route`, `method`, `headers`, `url`…) refuses the call. */
const CALL_KEYS = new Set(['id', 'v', 'ts', 'kind', 'tool', 'args']);

/** Caps on what a call's args may hold, applied before anything looks at them. */
export const MAX_ARG_STRING = 32 * 1024;
const MAX_ARG_DEPTH = 6;
const MAX_ARG_ITEMS = 200;
const BANNED_KEYS = new Set(['__proto__', 'constructor', 'prototype']);

function readCall(r: Record<string, unknown>, ts: number): CallEntry | null {
  const id = r.id as string;
  // No safe file name, no reply: dropped like any other bad line.
  if (!CALL_ID_RE.test(id)) return null;
  const v = typeof r.v === 'number' && Number.isFinite(r.v) ? r.v : -1;
  const tool = typeof r.tool === 'string' && TOOL_RE.test(r.tool) ? r.tool : '';
  const refuse = (why: string): CallEntry => ({ id, ts, kind: 'call', v, tool, args: {}, refused: why });
  const extra = Object.keys(r).filter((k) => !CALL_KEYS.has(k));
  if (extra.length) return refuse(`a call line holds only id, v, ts, kind, tool and args; this one also had ${extra.slice(0, 3).map((k) => JSON.stringify(k.slice(0, 40))).join(', ')}`);
  if (v !== OUTBOX_PROTOCOL_VERSION) return refuse(`protocol version mismatch: the box wrote v${v < 0 ? '?' : v}, Shephrd speaks v${OUTBOX_PROTOCOL_VERSION}; update the shephrd plugin in the box image`);
  if (!tool) return refuse('bad tool name');
  if (r.args !== undefined && (!r.args || typeof r.args !== 'object' || Array.isArray(r.args))) return refuse('args must be an object');
  const args = capArgs(r.args ?? {}, 0);
  if (args === TOO_DEEP) return refuse(`args nest deeper than ${MAX_ARG_DEPTH} levels`);
  return { id, ts, kind: 'call', v, tool, args: args as Record<string, unknown>, refused: null };
}

const TOO_DEEP = Symbol('too deep');

/** A copy of untrusted JSON with every string capped, long arrays and objects cut, and prototype keys dropped. */
function capArgs(x: unknown, depth: number): unknown {
  if (typeof x === 'string') return x.length > MAX_ARG_STRING ? x.slice(0, MAX_ARG_STRING) : x;
  if (x === null || typeof x !== 'object') return x;
  if (depth >= MAX_ARG_DEPTH) return TOO_DEEP;
  if (Array.isArray(x)) {
    const out: unknown[] = [];
    for (const item of x.slice(0, MAX_ARG_ITEMS)) {
      const c = capArgs(item, depth + 1);
      if (c === TOO_DEEP) return TOO_DEEP;
      out.push(c);
    }
    return out;
  }
  const out: Record<string, unknown> = {};
  for (const [k, val] of Object.entries(x).slice(0, MAX_ARG_ITEMS)) {
    if (BANNED_KEYS.has(k) || k.length > 64) continue;
    const c = capArgs(val, depth + 1);
    if (c === TOO_DEEP) return TOO_DEEP;
    out[k] = c;
  }
  return out;
}

/**
 * Remembers which entry ids were delivered, per box, so a re-read (offset lost after a restart, a retried poll) never
 * delivers twice. Bounded: the oldest ids are forgotten past `max`, which is far more than one box writes between polls.
 */
export class OutboxDedupe {
  private seen = new Map<string, Set<string>>();
  private order = new Map<string, string[]>();
  private readonly max: number;

  constructor(max = 5000) {
    this.max = max;
  }

  /** True the first time an id is offered for a box; false after. */
  admit(box: string, id: string): boolean {
    let s = this.seen.get(box);
    let o = this.order.get(box);
    if (!s || !o) {
      s = new Set();
      o = [];
      this.seen.set(box, s);
      this.order.set(box, o);
    }
    if (s.has(id)) return false;
    s.add(id);
    o.push(id);
    while (o.length > this.max) s.delete(o.shift()!);
    return true;
  }

  forget(box: string) {
    this.seen.delete(box);
    this.order.delete(box);
  }
}

/**
 * The herdr agent state an outbox hook event implies, or null when it doesn't change it. A box sends every hook event
 * (plugins/claude-code/hooks/hooks.json): a tool starting (`PreToolUse`) or a compaction (`PreCompact`) means the turn is
 * running; `SessionStart` and `SubagentStop` say nothing about the lead agent's turn. `Notification` says nothing either:
 * Claude sends it for an idle "waiting for your input" as much as for a permission prompt, so it never means `blocked`
 * (a prompt reaches a card through its hook, or the screen watch).
 */
export function stateForHook(event: unknown): 'working' | 'idle' | null {
  switch (event) {
    case 'UserPromptSubmit':
    case 'PreToolUse':
    case 'PostToolUse':
    case 'PostToolUseFailure':
    case 'PreCompact':
      return 'working';
    case 'Stop':
      return 'idle';
    default:
      return null;
  }
}

/** Old entries (the Mac slept through them) go to the activity log only, not as fresh Workspace-agent pings. */
export const STALE_REPORT_MS = 6 * 3600_000;

export function isStale(e: OutboxEntry, now: number): boolean {
  const report = e.kind === 'report' || (e.kind === 'call' && e.tool === 'report_to_workspace');
  return report && e.ts > 0 && now - e.ts > STALE_REPORT_MS;
}
