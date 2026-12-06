import type { Orchestrator, SessionPhase } from '@shephrd/shared';
import { db } from '../store/db.ts';

/**
 * Whose turn it is in each Project or Session, so "Needs you" never shows a card for something that is already being
 * handled. Two timestamps per Orchestrator, in SQLite:
 *
 * - `acted_at`: you or the Workspace agent last sent it something (a message, an answer, keys, `send_to_session`);
 * - `done_at`: its lead last finished a turn after working.
 *
 * Phase, first match wins: blocked → `needs-you`; its lead or a Worker working, or `stillRunning` → `working`; acted after its last
 * finished turn (and less than HANDOFF_MS ago) → `handed-off`; an open PR → `ready-for-review`; else `idle`.
 */

const HANDOFF_MS = 15 * 60_000;

db.exec(`CREATE TABLE IF NOT EXISTS session_phase (orchestrator_id TEXT PRIMARY KEY, acted_at INTEGER NOT NULL DEFAULT 0, done_at INTEGER NOT NULL DEFAULT 0)`);

const upsertActed = db.prepare(
  `INSERT INTO session_phase (orchestrator_id, acted_at) VALUES (?, ?) ON CONFLICT (orchestrator_id) DO UPDATE SET acted_at = excluded.acted_at`,
);
const upsertDone = db.prepare(
  `INSERT INTO session_phase (orchestrator_id, done_at) VALUES (?, ?) ON CONFLICT (orchestrator_id) DO UPDATE SET done_at = excluded.done_at`,
);
const read = db.prepare(`SELECT acted_at, done_at FROM session_phase WHERE orchestrator_id = ?`);

const actedListeners = new Set<(orchestratorId: string, byUser: boolean) => void>();

/** Called on every `markActed` (attention.ts re-evaluates "Needs you" at once). Returns the unsubscribe. */
export function onActed(fn: (orchestratorId: string, byUser: boolean) => void): () => void {
  actedListeners.add(fn);
  return () => actedListeners.delete(fn);
}

/** You (or the Workspace agent: `byUser` false) sent it something: the ball is in its court. */
export function markActed(orchestratorId: string, at = Date.now(), byUser = true) {
  upsertActed.run(orchestratorId, at);
  for (const fn of actedListeners) fn(orchestratorId, byUser);
}

/** Its lead finished a turn after working. */
export function markDone(orchestratorId: string, at = Date.now()) {
  upsertDone.run(orchestratorId, at);
}

/** When its lead last finished a turn (0: never seen). */
export function lastTurnEnd(orchestratorId: string): number {
  return (read.get(orchestratorId) as { done_at: number } | undefined)?.done_at ?? 0;
}

export function phaseOf(o: Orchestrator, hasOpenPr: boolean, now = Date.now()): SessionPhase {
  if (o.needsYou) return 'needs-you';
  if (o.agents[0]?.status === 'working' || o.spawned.some((w) => w.status === 'working')) return 'working';
  // Idle between waves of a fleet run, or with Workers still out: not finished, so no cards yet.
  if (stillRunning(o)) return 'working';
  const row = read.get(o.id) as { acted_at: number; done_at: number } | undefined;
  if (row && row.acted_at > row.done_at && now - row.acted_at < HANDOFF_MS) return 'handed-off';
  return hasOpenPr ? 'ready-for-review' : 'idle';
}

/** Whether a Project's finished/PR cards belong in "Needs you" right now. */
export const showsCards = (phase: SessionPhase) => phase === 'ready-for-review' || phase === 'idle';

/**
 * Why a Project's work is still under way although its lead just ended a turn, or null. A turn ending is never "done":
 * a fleet orchestrator goes idle between waves while its Workers run. Still running when:
 * - its tab label carries a fleet progress tag that isn't terminal (`[w4/6 dispatch 13/17]`, not `[done 17/17]`);
 * - it has a live Worker (working or blocked);
 * - its reported plan is planning/running, or has todos not yet merged.
 */
export function stillRunning(o: Orchestrator): string | null {
  const tag = o.name.match(/\[([^\]]*?)(\d+)\/(\d+)\]/);
  if (tag && !/\b(done|failed)\b/i.test(tag[1]!) && Number(tag[2]) < Number(tag[3])) return `its fleet run is at ${tag[0]}`;
  const live = o.spawned.filter((w) => w.status === 'working' || w.status === 'blocked').length;
  if (live) return live === 1 ? 'a Worker is still running' : `${live} Workers are still running`;
  if (o.plan && (o.plan.status === 'planning' || o.plan.status === 'running')) {
    const todos = o.plan.waves.flatMap((w) => w.todos);
    const merged = todos.filter((t) => t.status === 'merged').length;
    return `its plan is ${o.plan.status}${todos.length ? ` (${merged}/${todos.length} merged)` : ''}`;
  }
  return null;
}

/** Whether an agent's closing reply ends by asking the user something (its last paragraph has a question). */
export function asksUser(reply: string): boolean {
  const paras = reply.replace(/```[\s\S]*?```/g, '').trim().split(/\n\s*\n/).filter((p) => p.trim());
  const last = paras.at(-1) ?? '';
  return /\?\s*\**\s*$/m.test(last) || /\b(want me to|should I|do you want|let me know (if|whether|which)|your call|which (one|option) do you)\b/i.test(last);
}
