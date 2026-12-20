/**
 * Box-push ingest: `POST /api/ingest/outbox` lets a cloud box push its outbox entries straight to the server instead
 * of waiting for the bridge's byte-offset poll (bridge.ts, which stays as the fallback — a line can arrive both ways
 * and the shared dedupe delivers it once).
 *
 * The security model is the outbox's own (outbox.ts): everything here is written by an agent that runs with bypassed
 * permissions, so it is data, never instructions.
 * - The envelope is zod-validated (`outboxPushSchema`, matching `OutboxPushRequest` in `@shephrd/shared`).
 * - Every entry is then re-serialized and run through `readEntry` — the exact parser the file poll uses — so a pushed
 *   line passes the same kind allowlist, key allowlist, protocol-version check and length caps as a file line.
 *   Nothing else in the payload is ever looked at.
 * - Which pane the entries speak as is never the caller's say: the bridge resolves the box id to the mirror pane it
 *   already tracks. A push for a box the bridge doesn't track is a 404, so a caller can't speak as an arbitrary pane.
 * - Rate-limited per box (`PUSH_LIMIT` pushes a minute) and size-capped twice: the API router's 256 KB JSON cap, and
 *   `MAX_ENTRIES_PER_PUSH` entries, each still under the outbox's own per-line cap after re-serialization.
 *
 * Transport authentication is the server's existing one and is not widened here: loopback with `X-Shephrd` (guard.ts),
 * or a paired full-scope device over the LAN listener. A reply a pushed call produces goes to the box's inbox file
 * exactly as a polled one's does — the push channel carries entries up, never replies down.
 */
import express from 'express';
import { z } from 'zod';
import type { OutboxPushRequest, OutboxPushResult } from '@shephrd/shared';
import { MAX_LINE_BYTES, type OutboxEntry, readEntry } from './outbox.ts';
import type { CloudBridge } from './bridge.ts';

/** Pushes one box may make per minute. A turn writes a handful of lines; the poll is the fallback past the limit. */
export const PUSH_LIMIT = 60;
export const PUSH_WINDOW_MS = 60_000;
/** Entries in one push. At the outbox's own cap a plan is the biggest line, and the router's JSON cap binds first. */
export const MAX_ENTRIES_PER_PUSH = 100;

const entrySchema = z
  .object({
    id: z.string().min(1).max(80),
    ts: z.number().finite(),
    kind: z.enum(['report', 'plan', 'hook', 'call']),
    v: z.number().finite().nullish(),
    body: z.record(z.string(), z.unknown()).optional(),
    tool: z.string().max(64).optional(),
    args: z.record(z.string(), z.unknown()).optional(),
  })
  .strict();

/** The wire envelope, validated before anything is read. Matches `OutboxPushRequest` (`z.infer` checked in the tests). */
export const outboxPushSchema = z
  .object({
    box: z.string().regex(/^[\w.-]{1,80}$/),
    entries: z.array(entrySchema).max(MAX_ENTRIES_PER_PUSH),
  })
  .strict();

/** compile-time check: the schema's inference and the wire type agree both ways. */
export type OutboxPushParsed = z.infer<typeof outboxPushSchema>;
const _wireCheck: OutboxPushParsed extends OutboxPushRequest ? (OutboxPushRequest extends OutboxPushParsed ? true : never) : never = true;
void _wireCheck;

/** Per-box token bucket. */
export class PushRateLimit {
  private readonly hits = new Map<string, number[]>();
  private readonly limit: number;
  private readonly windowMs: number;
  private readonly now: () => number;

  constructor(limit = PUSH_LIMIT, windowMs = PUSH_WINDOW_MS, now: () => number = () => Date.now()) {
    this.limit = limit;
    this.windowMs = windowMs;
    this.now = now;
  }

  /** True when this push may run. */
  admit(box: string): boolean {
    const now = this.now();
    const list = (this.hits.get(box) ?? []).filter((t) => now - t < this.windowMs);
    if (list.length >= this.limit) {
      this.hits.set(box, list);
      return false;
    }
    list.push(now);
    this.hits.set(box, list);
    return true;
  }
}

/**
 * The validated entries of a push: zod first, then each entry re-serialized through `readEntry` (the file poll's own
 * parser, size cap included). Pure — the route delivers what comes back. Never throws.
 */
export function readPushEntries(body: unknown): { entries: OutboxEntry[]; rejected: number } | { error: string } {
  const parsed = outboxPushSchema.safeParse(body);
  if (!parsed.success) return { error: parsed.error.issues[0] ? `${parsed.error.issues[0].path.join('.') || 'body'}: ${parsed.error.issues[0].message}` : 'bad push body' };
  const entries: OutboxEntry[] = [];
  let rejected = 0;
  for (const raw of parsed.data.entries) {
    const line = JSON.stringify(raw);
    // The same per-line cap as the file, and the same strict parse: one bad line never fails the batch.
    const e = Buffer.byteLength(line) > MAX_LINE_BYTES ? null : readEntry(line);
    if (e) entries.push(e);
    else rejected++;
  }
  return { entries, rejected };
}

export interface IngestDeps {
  /** The live bridge, when cloud Sessions exist (`cloud/session.ts` `cloud()`); a server may have none until the first spawn. */
  bridge(): CloudBridge | null;
  rateLimit?: PushRateLimit;
}

export function ingestRouter(deps: IngestDeps) {
  const r = express.Router();
  const limit = deps.rateLimit ?? new PushRateLimit();

  r.post('/ingest/outbox', async (req, res) => {
    const box = typeof req.body?.box === 'string' ? req.body.box : '';
    if (!box || !limit.admit(box)) return void res.status(429).json({ error: 'push rate limit' });
    const read = readPushEntries(req.body);
    if ('error' in read) return void res.status(400).json({ error: read.error });
    const bridge = deps.bridge();
    if (!bridge) return void res.status(404).json({ error: 'unknown box' });
    const out = await bridge.acceptPush(box, read.entries).catch((err) => {
      console.error(`[cloud] ingest ${box}:`, (err as Error).message.slice(0, 200));
      return null;
    });
    if (!out) return void res.status(404).json({ error: 'unknown box' });
    const result: OutboxPushResult = { accepted: out.accepted, duplicate: out.duplicate, rejected: read.rejected };
    res.json(result);
  });

  return r;
}
