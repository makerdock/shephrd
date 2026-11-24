import type { MemoryKind } from '@shephrd/shared';
import { db } from '../store/db.ts';
import { cosine, fromBlob } from './embed.ts';
import { DURABLE, remember, SUPERSEDE_COSINE, withSchemaRetry } from './memory.ts';

/**
 * Memory upkeep, local and deterministic (no model call). One pass per Workspace:
 *
 * 1. **Duplicates**: durable memories (preference, decision, fact, outcome) closer than `SUPERSEDE_COSINE` fold into
 *    the newest; event memories of one ref (a Session's reports) closer than `EVENT_DUP_COSINE` likewise. The kept row
 *    takes the highest importance (+0.05 for being repeated).
 * 2. **Digests**: a ref with `DIGEST_MIN` or more active report/reply rows older than `DIGEST_AFTER_DAYS` gets one
 *    `note` digest (its first, last and decisive lines: PRs, merges, blockers, decisions), and those rows fold into it.
 * 3. **Stale**: event memories (report, reply, note) older than `STALE_AFTER_DAYS`, never recalled and of low importance,
 *    become `stale`: still searchable, ranked lower, never auto-injected.
 *
 * Nothing is deleted: a folded row keeps its text (FTS) and points at what replaced it (`merged_into`).
 */

export const EVENT_DUP_COSINE = 0.92;
export const DIGEST_MIN = 6;
export const DIGEST_AFTER_DAYS = 14;
export const STALE_AFTER_DAYS = 45;
const EVENTS: MemoryKind[] = ['report', 'reply', 'note'];
const DAY = 86_400_000;

export interface ConsolidateResult {
  merged: number;
  digests: number;
  stale: number;
}

interface Row {
  id: number;
  kind: MemoryKind;
  ref: string;
  ts: number;
  importance: number;
  hits: number;
  vec: Float32Array | null;
}

function activeRows(workspaceId: string): Row[] {
  const rows = db
    .prepare(`SELECT id, kind, ref, ts, importance, hits, vec FROM memory_meta WHERE workspace_id = ? AND status = 'active' ORDER BY ts DESC, id DESC LIMIT 20000`)
    .all(workspaceId) as { id: number; kind: MemoryKind; ref: string; ts: number; importance: number; hits: number; vec: Uint8Array | null }[];
  return rows.map((r) => ({ id: Number(r.id), kind: r.kind, ref: r.ref, ts: Number(r.ts), importance: Number(r.importance), hits: Number(r.hits), vec: fromBlob(r.vec) }));
}

const fold = (from: number, into: number) => db.prepare(`UPDATE memory_meta SET status = 'merged', merged_into = ? WHERE id = ?`).run(into, from);

/** Fold near-duplicates within each group into its newest member. Rows come newest first. */
function dedupe(groups: Map<string, Row[]>, threshold: number): number {
  let merged = 0;
  for (const rows of groups.values()) {
    const kept: Row[] = [];
    for (const r of rows) {
      const twin = r.vec ? kept.find((k) => k.vec && cosine(k.vec, r.vec!) >= threshold) : undefined;
      if (!twin) {
        kept.push(r);
        continue;
      }
      fold(r.id, twin.id);
      twin.importance = Math.min(1, Math.max(twin.importance, r.importance) + 0.05);
      db.prepare(`UPDATE memory_meta SET importance = ?, hits = hits + ? WHERE id = ?`).run(twin.importance, r.hits, twin.id);
      merged++;
    }
  }
  return merged;
}

const DECISIVE = /\b(PR|pull\/\d+|merged|opened|blocked|decided|delivered|failed|shipped|released|closed|done)\b/i;

/** One digest line per ref: first, decisive and last updates, under ~900 chars. */
export function digestText(ref: string, items: { text: string; ts: number }[]): string {
  const sorted = [...items].sort((a, b) => a.ts - b.ts);
  const day = (t: number) => new Date(t).toISOString().slice(0, 10);
  const pick = new Set<number>([0, sorted.length - 1]);
  sorted.forEach((x, i) => {
    if (pick.size < 6 && DECISIVE.test(x.text)) pick.add(i);
  });
  const lines = [...pick].sort((a, b) => a - b).map((i) => `${day(sorted[i]!.ts)}: ${sorted[i]!.text.replace(/\s+/g, ' ').slice(0, 160)}`);
  return `Digest of ${sorted.length} updates on ${ref} (${day(sorted[0]!.ts)} to ${day(sorted.at(-1)!.ts)}): ${lines.join(' | ')}`.slice(0, 900);
}

/** Run every step for one Workspace (or every Workspace with memories). */
export function consolidate(opts: { workspaceId?: string; now?: number } = {}): ConsolidateResult {
  const now = opts.now ?? Date.now();
  const total: ConsolidateResult = { merged: 0, digests: 0, stale: 0 };
  const wss = opts.workspaceId !== undefined ? [opts.workspaceId] : (db.prepare(`SELECT DISTINCT workspace_id AS w FROM memory_meta`).all() as { w: string }[]).map((r) => r.w);
  for (const ws of wss) withSchemaRetry(() => consolidateOne(ws, now, total));
  return total;
}

/** One Workspace's pass; every step is safe to re-run, so a retried pass doesn't double count much. */
function consolidateOne(ws: string, now: number, total: ConsolidateResult) {
  {
    // 1. Duplicates.
    const rows = activeRows(ws);
    const durable = new Map<string, Row[]>();
    const events = new Map<string, Row[]>();
    for (const r of rows) {
      if (DURABLE.has(r.kind)) (durable.get(r.kind) ?? durable.set(r.kind, []).get(r.kind)!).push(r);
      else (events.get(`${r.kind}\u0000${r.ref}`) ?? events.set(`${r.kind}\u0000${r.ref}`, []).get(`${r.kind}\u0000${r.ref}`)!).push(r);
    }
    total.merged += dedupe(durable, SUPERSEDE_COSINE) + dedupe(events, EVENT_DUP_COSINE);

    // 2. Digests of old report/reply runs per ref.
    const old = db
      .prepare(`SELECT x.id, x.ref, x.ts, m.text FROM memory_meta x JOIN memory m ON m.rowid = x.id WHERE x.workspace_id = ? AND x.status = 'active' AND x.kind IN ('report', 'reply') AND x.ts < ? ORDER BY x.ts`)
      .all(ws, now - DIGEST_AFTER_DAYS * DAY) as { id: number; ref: string; ts: number; text: string }[];
    const byRef = new Map<string, typeof old>();
    for (const r of old) (byRef.get(r.ref) ?? byRef.set(r.ref, []).get(r.ref)!).push(r);
    for (const [ref, items] of byRef) {
      if (items.length < DIGEST_MIN) continue;
      const text = digestText(ref, items.map((i) => ({ text: i.text, ts: Number(i.ts) })));
      const id = remember({ kind: 'note', ref, workspaceId: ws, text, ts: Math.max(...items.map((i) => Number(i.ts))), importance: 0.5 });
      if (id === null) continue;
      for (const i of items) if (Number(i.id) !== id) fold(Number(i.id), id);
      total.digests++;
    }

    // 3. Stale events.
    total.stale += Number(
      db
        .prepare(`UPDATE memory_meta SET status = 'stale' WHERE workspace_id = ? AND status = 'active' AND kind IN (${EVENTS.map(() => '?').join(',')}) AND ts < ? AND hits = 0 AND importance < 0.5`)
        .run(ws, ...EVENTS, now - STALE_AFTER_DAYS * DAY).changes,
    );
  }
}

let timer: ReturnType<typeof setInterval> | null = null;

/** Consolidate two minutes after start, then every six hours. Timers are unref'd: they never hold the process open. */
export function startConsolidation(log: (msg: string) => void = (m) => console.log(m)) {
  if (timer) return;
  const runOnce = () => {
    try {
      const r = consolidate();
      if (r.merged || r.digests || r.stale) log(`[memory] consolidated: ${r.merged} merged, ${r.digests} digests, ${r.stale} stale`);
    } catch (err) {
      log(`[memory] consolidation failed: ${(err as Error).message}`);
    }
  };
  setTimeout(runOnce, 2 * 60_000).unref?.();
  timer = setInterval(runOnce, 6 * 3600_000);
  timer.unref?.();
}
