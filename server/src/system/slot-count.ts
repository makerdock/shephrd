import type { SlotAgent } from '@shephrd/shared';

/**
 * Which local agents hold a slot (slots.ts `used()`). A herdr agent that is merely open does not: done and idle panes and
 * the Ideas pipeline's planning panes used to hold a slot until someone closed them, so "5 of 3 used" never drained.
 *
 * - `working` and `unknown` always count (never treated as free).
 * - `blocked` counts for `BLOCKED_MS` (they usually resume after a permission answer), then is released.
 * - `idle` / `done` count for `GRACE_MS` after work ended, then are released.
 * - Ideas panes (`ideas`) count while working, plus `GRACE_MS` after; blocked Ideas panes do not get the long blocked window.
 *
 * This is counting only: nothing here closes, pauses or signals a pane. herdr gives no status-change time, so the
 * tracker remembers when it first saw each status; after a restart every pane starts a fresh window (counted longer,
 * never freed early).
 */
export const GRACE_MS = 5 * 60_000;
export const BLOCKED_MS = 30 * 60_000;

export interface SlotInput {
  paneId: string;
  name: string;
  workspaceId: string;
  source: 'shephrd' | 'seen';
  status: string;
  ideas: boolean;
}

/** pane → the status it has had since `since`. */
export type SlotTracker = Map<string, { status: string; since: number }>;

export function classifyAgents(inputs: SlotInput[], tracker: SlotTracker, now: number): SlotAgent[] {
  const live = new Set(inputs.map((i) => i.paneId));
  for (const id of tracker.keys()) if (!live.has(id)) tracker.delete(id);
  return inputs.map((i) => {
    const seen = tracker.get(i.paneId);
    const t = seen && seen.status === i.status ? seen : { status: i.status, since: now };
    tracker.set(i.paneId, t);
    const age = now - t.since;
    const base: SlotAgent = { paneId: i.paneId, name: i.name, workspaceId: i.workspaceId, source: i.source, status: i.status, ...(i.ideas ? { ideas: true } : {}) };
    if (i.status === 'working' || i.status === 'unknown') return { ...base, counted: true };
    const blockedLong = i.status === 'blocked' && !i.ideas;
    const window = blockedLong ? BLOCKED_MS : GRACE_MS;
    if (age < window) return { ...base, counted: true };
    const minutes = Math.round(window / 60_000);
    const what = i.status === 'blocked' ? `blocked > ${minutes} min` : `${i.status}${i.ideas ? ', Ideas' : ''} > ${minutes} min`;
    return { ...base, counted: false, released: `released (${what})` };
  });
}
