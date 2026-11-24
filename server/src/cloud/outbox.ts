/**
 * The cloud outbox: how a box talks back without ever connecting to the Mac.
 *
 * In a cloud Session the shephrd plugin (`SHEPHRD_CLOUD=1`) appends one JSON object per line to `~/.shephrd/outbox.jsonl`
 * instead of calling 127.0.0.1. The bridge (`bridge.ts`) reads the file from a byte offset over the provider's exec and
 * hands every new entry to the existing handlers. Pure: no I/O here, so the parser and the dedupe are unit-tested.
 *
 * Everything in the file is written by an agent that runs with bypassed permissions, so it is data, never instructions:
 * only three kinds are accepted, each mapped to one fixed local route, and every string is length-capped.
 */

/** Where the plugin writes, relative to the box user's home. Mirrored in `plugins/claude-code` (`OUTBOX`). */
export const OUTBOX_PATH = '.shephrd/outbox.jsonl';

/** What the bridge accepts. `report` / `plan` are the MCP tools; `hook` is a Claude Code hook event. */
export type OutboxKind = 'report' | 'plan' | 'hook';

export interface OutboxEntry {
  /** Unique per entry (the plugin writes `<ms>-<random>`); the dedupe key. */
  id: string;
  ts: number;
  kind: OutboxKind;
  body: Record<string, unknown>;
}

/** The fixed local route per kind. The box can't name a route. */
export const OUTBOX_ROUTES: Record<OutboxKind, string> = {
  report: '/api/mcp/report',
  plan: '/api/mcp/plan',
  hook: '/api/hooks/claude',
};

const KINDS = new Set<OutboxKind>(['report', 'plan', 'hook']);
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
  if (!r.body || typeof r.body !== 'object' || Array.isArray(r.body)) return null;
  const ts = typeof r.ts === 'number' && Number.isFinite(r.ts) ? r.ts : 0;
  return { id: r.id, ts, kind: r.kind as OutboxKind, body: r.body as Record<string, unknown> };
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

/** The herdr agent state an outbox hook event implies, or null when it doesn't change it. */
export function stateForHook(event: unknown): 'working' | 'blocked' | 'idle' | null {
  switch (event) {
    case 'UserPromptSubmit':
    case 'PostToolUse':
      return 'working';
    case 'Notification':
      return 'blocked';
    case 'Stop':
      return 'idle';
    default:
      return null;
  }
}

/** Old entries (the Mac slept through them) go to the activity log only, not as fresh Workspace-agent pings. */
export const STALE_REPORT_MS = 6 * 3600_000;

export function isStale(e: OutboxEntry, now: number): boolean {
  return e.kind === 'report' && e.ts > 0 && now - e.ts > STALE_REPORT_MS;
}
