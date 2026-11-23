import type { Orchestrator, Reminder } from '@shephrd/shared';
import { ReminderError, addReminder, cancelReminder, getReminder, snoozeReminder } from './reminders.ts';
import { describeSchedule } from './schedule.ts';

/**
 * The Workspace agent's reminder tools, shared by both of its homes: the headless agent's in-process MCP server
 * (`agent.ts` `tools()`) and the shephrd plugin's `/mcp/reminders*` routes (`routes.ts`) for a Workspace agent running as a
 * Claude Code tab. Parsing, dedupe and caps stay in `reminders.ts`; this maps tool input onto it and shapes the compact
 * JSON the model reads back. Pure (no `Fleet`), so tests import it directly.
 */

/** The `when` field's description: the same words in the in-process tool and the plugin's schema. */
export const WHEN_HELP =
  'When it fires, read in `timezone`: a delay ("3d", "in 2h"), a moment ("tomorrow 9am", "friday 4pm"), a recurring schedule ("every weekday at 10am", "every 6h", "every monday 9am"), or a 5-field cron ("0 10 * * 1-5"). Recurring ones run at most every 15 minutes, 10 per Workspace.';

export interface ReminderToolInput {
  title?: string;
  task: string;
  when: string;
  /** IANA; defaults to the server's timezone. */
  timezone?: string;
  /** The Session/Project it is about: tab id, Lead pane id, branch, request id or name. Omit for the Workspace. */
  session?: string;
}

/** A Session/Project by tab id, Lead pane id, branch, request id, or name (case-insensitive). */
export function findSessionRef(orchestrators: Orchestrator[], ref: string): Orchestrator | undefined {
  const needle = ref.trim().toLowerCase();
  return orchestrators.find(
    (o) => o.id === ref || o.leadPaneId === ref || o.session?.branch === ref || o.session?.requestId === ref || o.name.toLowerCase() === needle,
  );
}

/** What the model reads back: the id, the schedule, and the next run as ISO. */
export function compactReminder(r: Reminder, deduped?: boolean) {
  return {
    id: r.id,
    title: r.title,
    task: r.task,
    when: r.when,
    schedule: describeSchedule(r.schedule),
    timezone: r.timezone,
    about: r.orchestratorId,
    nextAt: r.nextAt ? new Date(r.nextAt).toISOString() : null,
    status: r.status,
    enabled: r.enabled,
    ...(r.builtin ? { builtin: r.builtin } : {}),
    ...(r.runs ? { runs: r.runs, lastResult: r.lastResult } : {}),
    ...(deduped === undefined ? {} : { deduped }),
  };
}

/**
 * `add_reminder`: resolve `session` in this Workspace, then `addReminder`. Throws `ReminderError` for an unknown
 * Session, and whatever `addReminder` throws (`ScheduleError` / `ReminderError`) for a bad `when`, the cap or the floor.
 */
export function addReminderFromTool(
  ws: { id: string; orchestrators: Orchestrator[] },
  input: ReminderToolInput,
  createdBy: string,
  now = Date.now(),
) {
  if (typeof input.task !== 'string' || !input.task.trim()) throw new ReminderError('task is required');
  if (typeof input.when !== 'string' || !input.when.trim()) throw new ReminderError('when is required ("3d", "tomorrow 9am", "every weekday at 10am")');
  let orchestratorId: string | null = null;
  if (typeof input.session === 'string' && input.session.trim()) {
    const o = findSessionRef(ws.orchestrators, input.session.trim());
    if (!o) throw new ReminderError(`no Session "${input.session}" in this Workspace; call list_sessions`);
    orchestratorId = o.id;
  }
  const { reminder, deduped } = addReminder(
    {
      workspaceId: ws.id,
      orchestratorId,
      title: typeof input.title === 'string' ? input.title : undefined,
      task: input.task,
      when: input.when,
      timezone: typeof input.timezone === 'string' ? input.timezone : undefined,
      createdBy,
    },
    now,
  );
  return { reminder, deduped, result: compactReminder(reminder, deduped) };
}

/** `list_reminders`: active first (soonest first), then the rest newest first, at most 50. */
export function listForTool(reminders: Reminder[]) {
  const active = reminders.filter((r) => r.status === 'active').sort((a, b) => (a.nextAt ?? Infinity) - (b.nextAt ?? Infinity));
  const rest = reminders.filter((r) => r.status !== 'active').sort((a, b) => b.createdAt - a.createdAt);
  return [...active, ...rest].slice(0, 50).map((r) => compactReminder(r));
}

/** A reminder of this Workspace, or null (another Workspace's id is as unknown as a made-up one). */
export function ownReminder(workspaceId: string, id: string): Reminder | null {
  const r = getReminder(id);
  return r && r.workspaceId === workspaceId ? r : null;
}

/** `cancel_reminder` within one Workspace; null when it isn't one of its reminders. */
export function cancelForTool(workspaceId: string, id: string): Reminder | null {
  return ownReminder(workspaceId, id) ? cancelReminder(id) : null;
}

/** `snooze_reminder` within one Workspace; null when it isn't one of its reminders. Throws like `snoozeReminder`. */
export function snoozeForTool(workspaceId: string, id: string, forText: string, now = Date.now()): Reminder | null {
  if (typeof forText !== 'string' || !forText.trim()) throw new ReminderError('for is required ("1h", "3d", "tomorrow 9am")');
  return ownReminder(workspaceId, id) ? snoozeReminder(id, forText, now) : null;
}
