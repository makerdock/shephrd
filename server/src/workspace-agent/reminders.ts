import { randomUUID } from 'node:crypto';
import type { Reminder, ScheduledItems } from '@shephrd/shared';
import { db } from '../store/db.ts';
import { remember } from './ledger.ts';
import { cancelOpenRuns, finishRun, lastRun, startRun } from './scheduler-runs.ts';
import { listRoutines } from './routines.ts';
import { ScheduleError, describeSchedule, formatAt, isRecurring, localTimezone, minGap, nextRun, parseDuration, parseSchedule, validTimezone } from './schedule.ts';

/**
 * Reminders: time-triggered check-ins, the Routine's time-based sibling. When one is due the Workspace agent gets
 * `[reminder] <title>: <task>` (plus ` (about "<Session>" [<id>])` when it targets a Session) through the same path as
 * `[report]`. Schedules are parsed by `schedule.ts`; `ReminderScheduler.tick()` runs on the `Routines` 30 s timer (one
 * scheduler for both).
 *
 * - Catch-up: a reminder that came due while the server was down fires once on the next tick; its next run is counted
 *   from now (missed runs collapse). A one-off becomes `done` after it fires.
 * - Dedupe: the same Workspace, target, normalized task and `when` as an active reminder returns that one.
 * - Caps: at most 10 active recurring non-built-in reminders per Workspace; recurring floor 15 min
 *   (`SHEPHRD_REMINDER_MIN_EVERY_MS` overrides it, for the e2e script).
 * - Built-ins (`BUILTINS`): the `health` Session health check and the `pr-ready` PR-ready check, one each per Workspace,
 *   created once by `ensureBuiltins` and never
 *   recreated (cancelling it pauses it). What it does when it fires is a handler registered with `setBuiltinHandler`.
 *
 * Importable without a live herdr (tests import it directly): no `Fleet` here, the scheduler takes plain callbacks.
 */

db.exec(`CREATE TABLE IF NOT EXISTS reminders (
  id TEXT PRIMARY KEY, workspace_id TEXT NOT NULL, status TEXT NOT NULL, next_at INTEGER, json TEXT NOT NULL
)`);

const MINUTE = 60_000;
/** How many finished reminders and routines `scheduledItems` lists (their logs stay reachable). */
const FINISHED_SHOWN = 10;
export const RECURRING_CAP = 10;
const DEFAULT_MIN_EVERY_MS = 15 * MINUTE;

export const HEALTH_CHECK = {
  title: 'Session health check',
  task: 'Check every active Session: moving, stuck, waiting on the user, or done.',
  when: 'every 2h',
} as const;

/** The PR-ready routine (pr-sweep.ts): keeps every Session PR ready for the user to merge; never merges. */
export const PR_READY_CHECK = {
  title: 'PR-ready check',
  task: "Keep every open Session PR ready to merge: conflicts and failing checks to their Session, stale branches updated, stale drafts closed. Never merge.",
  when: 'every 30m',
} as const;

/** Every built-in, made once per Workspace by `ensureBuiltins`. */
export const BUILTINS = [
  { builtin: 'health', ...HEALTH_CHECK },
  { builtin: 'pr-ready', ...PR_READY_CHECK },
] as const;

/** A request the caller should fix (cap, floor, paused): a 400, like `ScheduleError`. */
export class ReminderError extends Error {}

export const isBadRequest = (err: unknown) => err instanceof ScheduleError || err instanceof ReminderError;

const minEveryMs = () => {
  const v = Number(process.env.SHEPHRD_REMINDER_MIN_EVERY_MS);
  return Number.isFinite(v) && v > 0 ? v : DEFAULT_MIN_EVERY_MS;
};

const save = (r: Reminder) =>
  db.prepare(`INSERT OR REPLACE INTO reminders (id, workspace_id, status, next_at, json) VALUES (?, ?, ?, ?, ?)`).run(r.id, r.workspaceId, r.status, r.nextAt, JSON.stringify(r));

const rows = (sql: string, ...args: (string | number)[]) => (db.prepare(sql).all(...args) as { json: string }[]).map((r) => JSON.parse(r.json) as Reminder);

/** Every reminder of a Workspace, newest first (active, done, cancelled). */
export function listReminders(workspaceId: string, activeOnly = false): Reminder[] {
  const list = rows(`SELECT json FROM reminders WHERE workspace_id = ? ${activeOnly ? `AND status = 'active'` : ''}`, workspaceId);
  return list.sort((a, b) => b.createdAt - a.createdAt).slice(0, 200);
}

export function getReminder(id: string): Reminder | null {
  const row = db.prepare(`SELECT json FROM reminders WHERE id = ?`).get(id) as { json: string } | undefined;
  return row ? (JSON.parse(row.json) as Reminder) : null;
}

const normalize = (s: string) => s.trim().toLowerCase().replace(/\s+/g, ' ');

/** One line for the agent's context and the ledger. */
export const describeReminder = (r: Reminder) =>
  `"${r.title}" — ${r.when} (${describeSchedule(r.schedule)}) · ${!r.enabled ? 'paused' : r.nextAt ? `next ${formatAt(r.nextAt, r.timezone)}` : 'not scheduled'}`;

/** Floor and cap for a recurring schedule; `except` is the reminder being rescheduled. */
function checkRecurring(r: Pick<Reminder, 'workspaceId' | 'schedule' | 'timezone' | 'builtin'>, now: number, except?: string) {
  if (!isRecurring(r.schedule)) return;
  const floor = minEveryMs();
  if (minGap(r.schedule, now, r.timezone) < floor) throw new ReminderError(`a recurring reminder can run at most every ${Math.round(floor / MINUTE)} minutes`);
  if (r.builtin) return;
  const recurring = listReminders(r.workspaceId, true).filter((x) => !x.builtin && x.id !== except && isRecurring(x.schedule));
  if (recurring.length >= RECURRING_CAP) throw new ReminderError(`this Workspace already has ${RECURRING_CAP} recurring reminders; cancel one first`);
}

export interface NewReminder {
  workspaceId: string;
  /** The Session/Project it is about; null for the Workspace. */
  orchestratorId: string | null;
  title?: string;
  task: string;
  when: string;
  /** IANA; defaults to the server's own timezone. */
  timezone?: string;
  createdBy: string;
  builtin?: Reminder['builtin'];
}

/** Add a reminder, or return the identical active one (`deduped`). Throws `ScheduleError` / `ReminderError` (400s). */
export function addReminder(n: NewReminder, now = Date.now()): { reminder: Reminder; deduped: boolean } {
  const task = n.task.trim();
  if (!task) throw new ReminderError('task is required');
  const timezone = n.timezone?.trim() || localTimezone();
  if (!validTimezone(timezone)) throw new ScheduleError(`unknown timezone "${timezone}"`);
  const when = n.when.trim().replace(/\s+/g, ' ');
  const schedule = parseSchedule(when, now, timezone);

  const same = listReminders(n.workspaceId, true).find(
    (r) => r.orchestratorId === n.orchestratorId && normalize(r.task) === normalize(task) && normalize(r.when) === normalize(when) && r.builtin === (n.builtin ?? null),
  );
  if (same) return { reminder: same, deduped: true };

  const builtin = n.builtin ?? null;
  checkRecurring({ workspaceId: n.workspaceId, schedule, timezone, builtin }, now);
  const r: Reminder = {
    id: `rm-${randomUUID().slice(0, 8)}`,
    workspaceId: n.workspaceId,
    orchestratorId: n.orchestratorId,
    title: (n.title?.trim() || task).slice(0, 120),
    task: task.slice(0, 2000),
    when,
    schedule,
    timezone,
    builtin,
    enabled: true,
    status: 'active',
    nextAt: nextRun(schedule, now, timezone),
    lastAt: null,
    runs: 0,
    lastResult: null,
    createdAt: now,
    createdBy: n.createdBy,
  };
  save(r);
  remember({ kind: 'note', ref: r.id, workspaceId: r.workspaceId, text: `Reminder ${describeReminder(r)} added by ${r.createdBy}: ${r.task}` });
  return { reminder: r, deduped: false };
}

/** Cancel a reminder; the built-in is paused instead (it is never deleted, so it is never recreated). */
export function cancelReminder(id: string): Reminder | null {
  const r = getReminder(id);
  if (!r || r.status !== 'active') return r;
  if (r.builtin) r.enabled = false;
  else r.status = 'cancelled';
  r.nextAt = null;
  save(r);
  cancelOpenRuns('reminder', id);
  return r;
}

/** Push the next run: `for` is a duration ("1h", "3d") or a moment ("tomorrow 9am"). A recurring one resumes after it. */
export function snoozeReminder(id: string, forText: string, now = Date.now()): Reminder | null {
  const r = getReminder(id);
  if (!r) return null;
  if (r.status !== 'active') throw new ReminderError(`reminder ${id} is ${r.status}`);
  if (!r.enabled) throw new ReminderError(`reminder ${id} is paused; resume it first`);
  const ms = parseDuration(forText);
  let at: number;
  if (ms) at = now + ms;
  else {
    const s = parseSchedule(forText, now, r.timezone);
    if (s.kind !== 'once') throw new ReminderError('snooze takes a duration ("1h", "3d") or a moment ("tomorrow 9am"), not a recurring schedule');
    at = s.at;
  }
  r.nextAt = at;
  save(r);
  return r;
}

/** Pause/resume (the built-in only), or reschedule with a new `when`. */
export function updateReminder(id: string, patch: { enabled?: boolean; when?: string }, now = Date.now()): Reminder | null {
  const r = getReminder(id);
  if (!r) return null;
  if (r.status !== 'active') throw new ReminderError(`reminder ${id} is ${r.status}`);
  if (patch.enabled !== undefined && patch.enabled !== r.enabled && !r.builtin) throw new ReminderError('only the built-in checks (Session health, PR-ready) can be paused; cancel this reminder instead');
  if (patch.when !== undefined) {
    const when = patch.when.trim().replace(/\s+/g, ' ');
    const schedule = parseSchedule(when, now, r.timezone);
    checkRecurring({ ...r, schedule }, now, r.id);
    r.when = when;
    r.schedule = schedule;
  }
  // Only a new schedule or a pause/resume moves the next run; a no-op PATCH keeps a snooze.
  const reschedule = patch.when !== undefined || (patch.enabled !== undefined && patch.enabled !== r.enabled);
  if (patch.enabled !== undefined) r.enabled = patch.enabled;
  if (patch.enabled === false) cancelOpenRuns('reminder', id);
  if (reschedule) r.nextAt = r.enabled ? nextRun(r.schedule, now, r.timezone) : null;
  save(r);
  return r;
}

/** What the app's "Automations" section shows: active reminders soonest first (paused last), active routines soonest first, then the 10 most recently finished of each. */
export function scheduledItems(workspaceId: string): ScheduledItems {
  const reminders = listReminders(workspaceId, true)
    .sort((a, b) => (a.nextAt ?? Infinity) - (b.nextAt ?? Infinity) || a.createdAt - b.createdAt)
    .map((r) => ({ ...r, lastRun: lastRun('reminder', r.id) }));
  const routines = listRoutines(workspaceId, true)
    .sort((a, b) => a.nextAt - b.nextAt)
    .map((r) => ({ ...r, lastRun: lastRun('routine', r.id) }));
  const finishedReminders = listReminders(workspaceId)
    .filter((r) => r.status === 'done')
    .sort((a, b) => (b.lastAt ?? 0) - (a.lastAt ?? 0))
    .slice(0, FINISHED_SHOWN)
    .map((r) => ({ ...r, lastRun: lastRun('reminder', r.id) }));
  const finishedRoutines = listRoutines(workspaceId)
    .filter((r) => r.status === 'fired' || r.status === 'expired')
    .sort((a, b) => (b.last?.at ?? b.createdAt) - (a.last?.at ?? a.createdAt))
    .slice(0, FINISHED_SHOWN)
    .map((r) => ({ ...r, lastRun: lastRun('routine', r.id) }));
  return { reminders, routines, finishedReminders, finishedRoutines };
}

/** Each built-in once per Workspace (`BUILTINS`; a paused or cancelled one is never recreated). Returns how many it made. */
export function ensureBuiltins(workspaceIds: string[], now = Date.now()): number {
  let made = 0;
  for (const workspaceId of workspaceIds) {
    for (const b of BUILTINS) {
      const has = db.prepare(`SELECT 1 FROM reminders WHERE workspace_id = ? AND json_extract(json, '$.builtin') = ? LIMIT 1`).get(workspaceId, b.builtin);
      if (has) continue;
      addReminder({ workspaceId, orchestratorId: null, title: b.title, task: b.task, when: b.when, createdBy: 'shephrd', builtin: b.builtin }, now);
      made++;
    }
  }
  return made;
}

/** The reminder after a run at `now`: one-offs are done; recurring ones are rescheduled from now (missed runs collapse). */
export function fire(r: Reminder, now: number): Reminder {
  const next: Reminder = { ...r, runs: r.runs + 1, lastAt: now };
  if (r.schedule.kind === 'once') {
    next.status = 'done';
    next.nextAt = null;
  } else next.nextAt = nextRun(r.schedule, now, r.timezone);
  return next;
}

// ---- Built-in handlers -------------------------------------------------------------------------

/**
 * What a built-in does when it fires. Return the message for the Workspace agent (delivered as
 * `[reminder] <title>: <message>`), or null to stay silent. Return `{message, summary}` to also set the reminder's
 * one-line `lastResult` (otherwise it is the message, or "no changes").
 */
export type BuiltinResult = string | null | { message: string | null; summary: string };
export type BuiltinHandler = (r: Reminder) => Promise<BuiltinResult>;

const handlers = new Map<NonNullable<Reminder['builtin']>, BuiltinHandler>();

export function setBuiltinHandler(kind: NonNullable<Reminder['builtin']>, fn: BuiltinHandler | null) {
  if (fn) handlers.set(kind, fn);
  else handlers.delete(kind);
}

// ---- The scheduler -------------------------------------------------------------------------------

export interface ReminderSchedulerDeps {
  /** Hand the text to the Workspace agent (`agents.get(ws).report(text, 'reminder')`). */
  deliver: (workspaceId: string, text: string, r: Reminder) => void;
  /** The live Workspaces, for `ensureBuiltins`. */
  workspaceIds?: () => string[];
  /** A Session's name for the `(about "<name>" [<id>])` suffix; null when it's gone. */
  sessionName?: (orchestratorId: string) => string | null;
  /** After any change (`fleet.publishStateSoon()`). */
  changed?: () => void;
}

/** Runs due reminders. Called from `Routines.tick()` on its 30 s timer; `tick(now)` is driven directly by tests. */
export class ReminderScheduler {
  private deps: ReminderSchedulerDeps;
  private running = false;

  constructor(deps: ReminderSchedulerDeps) {
    this.deps = deps;
  }

  /** The text delivered for a normal reminder. */
  text(r: Reminder): string {
    if (!r.orchestratorId) return `${r.title}: ${r.task}`;
    const name = this.deps.sessionName?.(r.orchestratorId) ?? null;
    return `${r.title}: ${r.task} (about ${name ? `"${name}" ` : ''}[${r.orchestratorId}])`;
  }

  async tick(now = Date.now()): Promise<void> {
    if (this.running) return;
    this.running = true;
    let changed = false;
    try {
      if (this.deps.workspaceIds && ensureBuiltins(this.deps.workspaceIds(), now) > 0) changed = true;
      const due = rows(`SELECT json FROM reminders WHERE status = 'active' AND next_at IS NOT NULL AND next_at <= ? ORDER BY next_at`, now);
      for (const r of due) {
        if (!r.enabled) continue;
        changed = true;
        await this.run(r, now).catch((err) => console.error('[reminders] run failed:', (err as Error).message));
      }
    } finally {
      this.running = false;
      if (changed) this.deps.changed?.();
    }
  }

  private async run(r: Reminder, now: number) {
    // Saved as fired before delivering: a crash mid-delivery must not fire it again on restart.
    const after = fire(r, now);
    save(after);
    const runId = startRun({ kind: 'reminder', itemId: r.id, workspaceId: r.workspaceId }, now);
    try {
      if (r.builtin) {
        const handler = handlers.get(r.builtin);
        if (!handler) {
          after.lastResult = 'no handler';
          save(after);
          finishRun(runId, 'skipped', `no handler is registered for the ${r.builtin} check`);
          return;
        }
        let out: BuiltinResult;
        try {
          out = await handler(after);
        } catch (err) {
          const message = (err as Error).message;
          after.lastResult = `failed: ${message}`.slice(0, 200);
          save(after);
          finishRun(runId, 'failed', message);
          return;
        }
        const message = typeof out === 'object' && out !== null ? out.message : out;
        const summary = typeof out === 'object' && out !== null ? out.summary : (out ?? 'no changes');
        // Re-read: the handler may have taken a while, and the user may have paused or rescheduled it meanwhile.
        const current = getReminder(r.id) ?? after;
        current.lastResult = summary.slice(0, 200);
        save(current);
        if (message) this.send(current, `${r.title}: ${message}`);
        finishRun(runId, 'ok', message && message !== summary ? `${summary}\n\n${message}` : summary);
        return;
      }
      after.lastResult = 'delivered';
      save(after);
      const text = this.text(r);
      this.send(after, text);
      finishRun(runId, 'ok', `Delivered to the Workspace agent: ${text}`);
    } catch (err) {
      finishRun(runId, 'failed', (err as Error).message);
      throw err;
    }
  }

  private send(r: Reminder, text: string) {
    remember({ kind: 'report', ref: r.id, workspaceId: r.workspaceId, text: `[reminder] ${text}` });
    this.deps.deliver(r.workspaceId, text, r);
  }
}
