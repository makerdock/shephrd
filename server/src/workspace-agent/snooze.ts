import type { AttentionItem, AttentionSnooze } from '@shephrd/shared';
import { db } from '../store/db.ts';

/**
 * Snoozed "Needs you" cards (`POST /attention/snooze`). A snoozed card is left out of the visible list, so it makes no
 * badge and no push, and is listed under "Snoozed (n)" instead. It comes back when:
 *
 * - `until` passes;
 * - the thing behind it changes (`changed`): a new question or delivery (title, a `done` card's turn, the delivery), or
 *   its PR's state, checks or review decision;
 * - you message its Session (`onActed`): `wakeSession`. A Session's own report, or the Workspace agent / Shephrd messaging
 *   it (recovery, liveness), is not a reason: whatever really changed shows in the keys above.
 *
 * A snooze follows the thing, not the card id: a card the agent re-raises under a new id (a re-asked decision, a retried
 * secret, a superseding card) adopts the snooze of the card it replaces (`adoptSnooze`, and the `subject` match in
 * `splitSnoozed`). A reworded question with the same choices is not new. A card that does wake is marked `woke`, once.
 *
 * Rows live in SQLite (`attention_snoozed`), so a snooze outlives a restart. A row whose card is gone stays until its
 * `until` passes, so a card that disappears and returns while still inside the snooze stays snoozed.
 */

db.exec(`CREATE TABLE IF NOT EXISTS attention_snoozed (
  id TEXT PRIMARY KEY, workspace_id TEXT NOT NULL, orchestrator_id TEXT, until INTEGER NOT NULL, at INTEGER NOT NULL, key TEXT NOT NULL
)`);
try {
  db.exec(`ALTER TABLE attention_snoozed ADD COLUMN subject TEXT`);
} catch {
  // already there
}
/** Cards that came back from a snooze because something new happened on them: marked "new" until they go. */
db.exec(`CREATE TABLE IF NOT EXISTS attention_woke (id TEXT PRIMARY KEY, workspace_id TEXT NOT NULL, at INTEGER NOT NULL)`);

/** The longest snooze accepted: 30 days. */
export const SNOOZE_MAX_MS = 30 * 24 * 60 * 60_000;

export interface SnoozeRow {
  id: string;
  workspaceId: string;
  orchestratorId: string | null;
  until: number;
  at: number;
  key: WakeKey;
  subject: string | null;
}

/** What a card's snooze watches: when any of it changes, the card wakes. */
export interface WakeKey {
  title: string;
  /** `state:checks:reviewDecision`, or null when the card had no PR. */
  pr: string | null;
  /** A chat decision's choices (sorted labels): a reworded question with the same choices is not a new question. */
  ask?: string;
  /** Set by `adoptSnooze`: the card took over this snooze, so its first look only records what it is now. */
  adopt?: boolean;
  /** A `done` card's turn (its `at`), a delivered outcome's `deliveredAt`; null otherwise. */
  turn: number | null;
}

export function wakeKey(i: AttentionItem): WakeKey {
  const decision = i.chat?.kind === 'decision';
  return {
    // A chat decision keys on its choices (`ask`), not its wording: `ask_decision` updating a card rewords it.
    title: decision ? '' : i.title,
    ...(decision ? { ask: i.options.map((o) => o.label).sort().join('\u0001') } : {}),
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
  if (now.ask !== undefined && before.ask !== undefined && before.ask !== now.ask) return true;
  if (now.title === '' && now.ask !== undefined) return now.pr !== null && before.pr !== null && before.pr !== now.pr;
  // A blocked card whose question isn't parsed (yet, or this time) says "… is waiting on you": not a new question.
  if (before.title !== now.title && !now.title.endsWith(' is waiting on you')) return true;
  if (now.pr === null) return false;
  return before.pr !== now.pr;
}

/** What a card is about, apart from its id: the same thing re-raised under a new id has the same subject. */
export function subjectOf(i: AttentionItem): string {
  return [i.workspaceId, i.kind, i.orchestratorId ?? '', i.pr?.url ?? ''].join('|');
}

type Raw = { id: string; workspace_id: string; orchestrator_id: string | null; until: number; at: number; key: string; subject?: string | null };
const toRow = (r: Raw): SnoozeRow => ({ id: r.id, workspaceId: r.workspace_id, orchestratorId: r.orchestrator_id, until: r.until, at: r.at, key: JSON.parse(r.key) as WakeKey, subject: r.subject ?? null });

export function snoozesFor(workspaceId: string): Map<string, SnoozeRow> {
  const rows = db.prepare(`SELECT * FROM attention_snoozed WHERE workspace_id = ?`).all(workspaceId) as Raw[];
  return new Map(rows.map((r) => [r.id, toRow(r)]));
}

export function getSnooze(id: string): SnoozeRow | null {
  const r = db.prepare(`SELECT * FROM attention_snoozed WHERE id = ?`).get(id) as Raw | undefined;
  return r ? toRow(r) : null;
}

export function saveSnooze(item: AttentionItem, until: number, at = Date.now()): AttentionSnooze {
  db.prepare(`INSERT OR REPLACE INTO attention_snoozed (id, workspace_id, orchestrator_id, until, at, key, subject) VALUES (?, ?, ?, ?, ?, ?, ?)`).run(
    item.id,
    item.workspaceId,
    item.orchestratorId,
    until,
    at,
    JSON.stringify(wakeKey(item)),
    subjectOf(item),
  );
  clearWoke(item.id);
  return { until, at };
}

/** A newer card replaces a snoozed one (superseded, re-asked): it takes over the snooze, as it is when first seen. */
export function adoptSnooze(row: SnoozeRow, toId: string): boolean {
  if (row.id === toId) return false;
  deleteSnooze(row.id);
  const key: WakeKey = { title: '', pr: null, turn: null, adopt: true };
  db.prepare(`INSERT OR REPLACE INTO attention_snoozed (id, workspace_id, orchestrator_id, until, at, key, subject) VALUES (?, ?, ?, ?, ?, ?, ?)`).run(
    toId,
    row.workspaceId,
    row.orchestratorId,
    row.until,
    row.at,
    JSON.stringify(key),
    row.subject,
  );
  return true;
}

export function clearWoke(id: string) {
  db.prepare(`DELETE FROM attention_woke WHERE id = ?`).run(id);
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
 * Split a Workspace's built list into what shows and what is snoozed. A card that changed materially is woken: its row
 * is deleted and it is marked `woke` (once). A card with no row of its own but the subject of a row whose card is gone
 * (re-raised under a new id) adopts that row. A row whose time is up was already dropped by `expireSnoozes`.
 */
export function splitSnoozed(items: AttentionItem[], rows: Map<string, SnoozeRow>, workspaceId?: string): { visible: AttentionItem[]; snoozed: AttentionItem[]; woke: string[] } {
  const visible: AttentionItem[] = [];
  const snoozed: AttentionItem[] = [];
  const woke: string[] = [];
  const present = new Set(items.map((i) => i.id));
  const orphans = [...rows.values()].filter((r) => !present.has(r.id) && r.subject);
  const wokeRows = workspaceId ? new Set((db.prepare(`SELECT id FROM attention_woke WHERE workspace_id = ?`).all(workspaceId) as { id: string }[]).map((r) => r.id)) : new Set<string>();
  for (const i of items) {
    let row = rows.get(i.id);
    if (!row) {
      const at = orphans.findIndex((r) => r.subject === subjectOf(i));
      if (at >= 0) {
        const [old] = orphans.splice(at, 1);
        if (adoptSnooze(old!, i.id)) {
          row = getSnooze(i.id) ?? undefined;
          rows.delete(old!.id);
        }
      }
    }
    if (!row) visible.push(wokeRows.has(i.id) ? { ...i, woke: true } : i);
    else if (row.key.adopt) {
      // First sight of a card that took over a snooze: what it is now becomes the baseline.
      saveSnooze(i, row.until, row.at);
      snoozed.push({ ...i, snooze: { until: row.until, at: row.at } });
    } else if (changed(row.key, wakeKey(i))) {
      deleteSnooze(i.id);
      woke.push(i.id);
      db.prepare(`INSERT OR REPLACE INTO attention_woke (id, workspace_id, at) VALUES (?, ?, ?)`).run(i.id, i.workspaceId, Date.now());
      visible.push({ ...i, woke: true });
    } else snoozed.push({ ...i, snooze: { until: row.until, at: row.at } });
  }
  if (workspaceId) {
    // A card that is gone (or snoozed again) is no longer "new".
    for (const id of wokeRows) if (!present.has(id)) clearWoke(id);
  }
  snoozed.sort((a, b) => a.snooze!.until - b.snooze!.until);
  return { visible, snoozed, woke };
}
