import { test } from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import type { Orchestrator } from '@shephrd/shared';

// Runs under `npm test` (a temp SHEPHRD_DATA_DIR). `node --test` runs each file in its own process at the same time, and
// two processes opening a brand-new shephrd.db race on `PRAGMA journal_mode = WAL` ("database is locked"), so this
// file opens its own db in a subfolder. The store is imported dynamically, after the env var is set.
const base = process.env.SHEPHRD_DATA_DIR ?? fs.mkdtempSync(path.join((await import('node:os')).tmpdir(), 'shephrd-test-'));
process.env.SHEPHRD_DATA_DIR = path.join(base, 'reminder-tools');
const { WHEN_HELP, addReminderFromTool, cancelForTool, compactReminder, findSessionRef, listForTool, snoozeForTool } = await import('./reminder-tools.ts');
const { ReminderError, getReminder, listReminders } = await import('./reminders.ts');
const { ScheduleError } = await import('./schedule.ts');

const H = 3_600_000;
const T0 = Date.parse('2026-11-23T12:00:00Z');
const wsId = () => `ws-${randomUUID().slice(0, 8)}`;

/** Just the fields `findSessionRef` reads. */
const orch = (id: string, name: string, branch?: string, requestId?: string) =>
  ({ id, name, leadPaneId: `${id}:p1`, session: branch ? { branch, requestId: requestId ?? null } : undefined }) as unknown as Orchestrator;

const workspace = (id = wsId()) => ({ id, orchestrators: [orch('w1:t2', 'Share links', 'feat/share-links', 'rq-1'), orch('w1:t3', 'Billing fix', 'fix/billing')] });

test('add_reminder maps tool input onto addReminder and answers compact JSON', () => {
  const ws = workspace();
  const out = addReminderFromTool(ws, { title: 'Prod errors', task: 'Check Sentry for share links', when: 'in 2h', timezone: 'UTC', session: 'feat/share-links' }, 'workspace agent', T0);
  assert.equal(out.deduped, false);
  assert.equal(out.reminder.workspaceId, ws.id);
  assert.equal(out.reminder.orchestratorId, 'w1:t2');
  assert.equal(out.reminder.createdBy, 'workspace agent');
  assert.equal(out.reminder.timezone, 'UTC');
  assert.deepEqual(out.result, {
    id: out.reminder.id,
    title: 'Prod errors',
    task: 'Check Sentry for share links',
    when: 'in 2h',
    schedule: 'once',
    timezone: 'UTC',
    about: 'w1:t2',
    nextAt: new Date(T0 + 2 * H).toISOString(),
    status: 'active',
    enabled: true,
    deduped: false,
  });
});

test('add_reminder dedupes an identical active reminder', () => {
  const ws = workspace();
  const a = addReminderFromTool(ws, { title: 'Daily PRs', task: 'Review open PRs', when: 'every weekday at 10am', timezone: 'UTC' }, 'workspace agent', T0);
  const b = addReminderFromTool(ws, { title: 'Daily PRs again', task: '  review   OPEN prs ', when: 'every weekday at 10am', timezone: 'UTC' }, 'workspace agent', T0);
  assert.equal(b.deduped, true);
  assert.equal(b.reminder.id, a.reminder.id);
  assert.equal(b.result.schedule, 'cron 0 10 * * 1-5');
  assert.equal(listReminders(ws.id).length, 1);
});

test('add_reminder resolves a Session by name, id or request id, and rejects an unknown one', () => {
  const ws = workspace();
  assert.equal(findSessionRef(ws.orchestrators, 'billing fix')?.id, 'w1:t3');
  assert.equal(findSessionRef(ws.orchestrators, 'w1:t3:p1')?.id, 'w1:t3');
  assert.equal(findSessionRef(ws.orchestrators, 'rq-1')?.id, 'w1:t2');
  assert.throws(() => addReminderFromTool(ws, { task: 'x', when: '3d', session: 'nope' }, 'workspace agent', T0), ReminderError);
  assert.equal(listReminders(ws.id).length, 0);
});

test('add_reminder surfaces parse, floor and missing-field errors as 400s', () => {
  const ws = workspace();
  assert.throws(() => addReminderFromTool(ws, { task: 'x', when: 'whenever you like' }, 'workspace agent', T0), ScheduleError);
  assert.throws(() => addReminderFromTool(ws, { task: 'x', when: 'every 5m' }, 'workspace agent', T0), ReminderError);
  assert.throws(() => addReminderFromTool(ws, { task: ' ', when: '3d' }, 'workspace agent', T0), ReminderError);
  assert.throws(() => addReminderFromTool(ws, { task: 'x', when: '' }, 'workspace agent', T0), ReminderError);
});

test('cancel and snooze only reach reminders of the same Workspace', () => {
  const ws = workspace();
  const other = wsId();
  const { reminder } = addReminderFromTool(ws, { title: 'Data', task: 'Check the funnel data', when: '3d', timezone: 'UTC' }, 'workspace agent', T0);
  assert.equal(cancelForTool(other, reminder.id), null);
  assert.equal(snoozeForTool(other, reminder.id, '1h', T0), null);
  assert.equal(getReminder(reminder.id)?.status, 'active');

  const snoozed = snoozeForTool(ws.id, reminder.id, '1h', T0);
  assert.equal(snoozed?.nextAt, T0 + H);
  assert.throws(() => snoozeForTool(ws.id, reminder.id, '', T0), ReminderError);

  const cancelled = cancelForTool(ws.id, reminder.id);
  assert.equal(cancelled?.status, 'cancelled');
  assert.equal(compactReminder(cancelled!).nextAt, null);
});

test('list_reminders puts active ones first, soonest first', () => {
  const ws = workspace();
  const late = addReminderFromTool(ws, { task: 'late', when: '3d', timezone: 'UTC' }, 'workspace agent', T0).reminder;
  const soon = addReminderFromTool(ws, { task: 'soon', when: 'in 1h', timezone: 'UTC' }, 'workspace agent', T0).reminder;
  const gone = addReminderFromTool(ws, { task: 'gone', when: 'in 2h', timezone: 'UTC' }, 'workspace agent', T0).reminder;
  cancelForTool(ws.id, gone.id);
  assert.deepEqual(listForTool(listReminders(ws.id)).map((r) => r.id), [soon.id, late.id, gone.id]);
});

test('the plugin advertises the same tools and when-help as the in-process agent', async () => {
  const src = await fs.promises.readFile(new URL('../../../plugins/claude-code/mcp/shephrd-mcp.mjs', import.meta.url), 'utf8');
  for (const name of ['add_reminder', 'list_reminders', 'cancel_reminder', 'snooze_reminder']) assert.ok(src.includes(`name: '${name}'`), name);
  assert.ok(src.includes(WHEN_HELP.replace(/'/g, "\\'")), 'when description matches WHEN_HELP');
});
