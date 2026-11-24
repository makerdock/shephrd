import type { AttentionItem, AttentionSnooze } from '@shephrd/shared';
import { db } from '../store/db.ts';

/**
 * Snoozed "Needs you" cards (`POST /attention/snooze`). A snoozed card is left out of the visible list, so it makes no
 * badge and no push, and is listed under "Snoozed (n)" instead. It comes back when:
 *
 * - `until` passes;
 * - the thing behind it changes (`changed`): a new question or delivery (title, a `done` card's turn, the delivery), or
 *   its PR's state, checks or review decision;
 * - its Session reports (`/mcp/report`) or you message it (`onActed`): `wakeSession`.
 *
 * Rows live in SQLite (`attention_snoozed`), so a snooze outlives a restart. A row whose card is gone stays until its
 * `until` passes, so a card that disappears and returns while still inside the snooze stays snoozed.
 */

db.exec(`CREATE TABLE IF NOT EXISTS attention_snoozed (
  id TEXT PRIMARY KEY, workspace_id TEXT NOT NULL, orchestrator_id TEXT, until INTEGER NOT NULL, at INTEGER NOT NULL, key TEXT NOT NULL
)`);

/** The longest snooze accepted: 30 days. */
export const SNOOZE_MAX_MS = 30 * 24 * 60 * 60_000;

export interface SnoozeRow {
  id: string;
  workspaceId: string;
  orchestratorId: string | null;
  until: number;
  at: number;
  key: WakeKey;
}

/** What a card's snooze watches: when any of it changes, the card wakes. */
export interface WakeKey {
  title: string;
  /** `state:checks:reviewDecision`, or null when the card had no PR. */
  pr: string | null;
  /** A `done` card's turn (its `at`), a delivered outcome's `deliveredAt`; null otherwise. */
  turn: number | null;
}

export function wakeKey(i: AttentionItem): WakeKey {
  return {
    title: i.title,
    pr: i.pr ? `${i.pr.state}:${i.pr.checks}:${i.pr.reviewDecision}` : null,
    turn: i.kind === 'done' ? i.at : (i.delivery?.deliveredAt ?? null),
  };
}

/**
 * Whether the card changed since it was snoozed. A PR that can't be read right now (null where there was one) is not a
 * change: a `gh` hiccup must not wake every snoozed PR card.
 */
export function changed(before: WakeKey, now: WakeKey): boolean {
  if (before.turn !== now.turn) return true;
  // A blocked card whose question isn't parsed (yet, or this time) says "… is waiting on you": not a new question.
  if (before.title !== now.title && !now.title.endsWith(' is waiting on you')) return true;
  if (now.pr === null) return false;
  return before.pr !== now.pr;
}

type Raw = { id: string; workspace_id: string; orchestrator_id: string | null; until: number; at: number; key: string };
const toRow = (r: Raw): SnoozeRow => ({ id: r.id, workspaceId: r.workspace_id, orchestratorId: r.orchestrator_id, until: r.until, at: r.at, key: JSON.parse(r.key) as WakeKey });

export function snoozesFor(workspaceId: string): Map<string, SnoozeRow> {
  const rows = db.prepare(`SELECT * FROM attention_snoozed WHERE workspace_id = ?`).all(workspaceId) as Raw[];
  return new Map(rows.map((r) => [r.id, toRow(r)]));
}

export function getSnooze(id: string): SnoozeRow | null {
  const r = db.prepare(`SELECT * FROM attention_snoozed WHERE id = ?`).get(id) as Raw | undefined;
  return r ? toRow(r) : null;
}

export function saveSnooze(item: AttentionItem, until: number, at = Date.now()): AttentionSnooze {
  db.prepare(`INSERT OR REPLACE INTO attention_snoozed (id, workspace_id, orchestrator_id, until, at, key) VALUES (?, ?, ?, ?, ?, ?)`).run(
    item.id,
    item.workspaceId,
    item.orchestratorId,
    until,
    at,
    JSON.stringify(wakeKey(item)),
  );
  return { until, at };
}

export function deleteSnooze(id: string): boolean {
  return db.prepare(`DELETE FROM attention_snoozed WHERE id = ?`).run(id).changes > 0;
}

/** Wake every card of one Session (it reported, or you messaged it). Returns the ids woken. */
export function wakeSession(orchestratorId: string): string[] {
  const rows = db.prepare(`SELECT id FROM attention_snoozed WHERE orchestrator_id = ?`).all(orchestratorId) as { id: string }[];
  if (rows.length) db.prepare(`DELETE FROM attention_snoozed WHERE orchestrator_id = ?`).run(orchestratorId);
  return rows.map((r) => r.id);
}

/** Drop the rows whose time is up (a woken card comes back on the rebuild that follows). */
export function expireSnoozes(now = Date.now()): number {
  return Number(db.prepare(`DELETE FROM attention_snoozed WHERE until <= ?`).run(now).changes);
}

/** Check an `until` from the wire: a finite epoch-ms time in the future, at most `SNOOZE_MAX_MS` away. */
export function validUntil(until: unknown, now = Date.now()): string | null {
  if (typeof until !== 'number' || !Number.isFinite(until)) return 'until must be a time in epoch milliseconds';
  if (until <= now) return 'until must be in the future';
  if (until - now > SNOOZE_MAX_MS) return 'until must be at most 30 days away';
  return null;
}

/**
 * Split a Workspace's built list into what shows and what is snoozed. A row whose card changed is deleted (the card
 * wakes); a row whose time is up was already dropped by `expireSnoozes`.
 */
export function splitSnoozed(items: AttentionItem[], rows: Map<string, SnoozeRow>): { visible: AttentionItem[]; snoozed: AttentionItem[]; woke: string[] } {
  const visible: AttentionItem[] = [];
  const snoozed: AttentionItem[] = [];
  const woke: string[] = [];
  for (const i of items) {
    const row = rows.get(i.id);
    if (!row) visible.push(i);
    else if (changed(row.key, wakeKey(i))) {
      deleteSnooze(i.id);
      woke.push(i.id);
      visible.push(i);
    } else snoozed.push({ ...i, snooze: { until: row.until, at: row.at } });
  }
  snoozed.sort((a, b) => a.snooze!.until - b.snooze!.until);
  return { visible, snoozed, woke };
}
