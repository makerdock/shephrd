import { test } from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import type { Reminder } from '@shephrd/shared';
import {
  HEALTH_CHECK,
  PR_READY_CHECK,
  RECURRING_CAP,
  ReminderError,
  ReminderScheduler,
  addReminder,
  cancelReminder,
  ensureBuiltins,
  fire,
  getReminder,
  listReminders,
  scheduledItems,
  setBuiltinHandler,
  snoozeReminder,
  updateReminder,
} from './reminders.ts';
import { ScheduleError } from './schedule.ts';

// Runs under `npm test` (a temp SHEPHRD_DATA_DIR). Each test uses its own Workspace id, so they share the db safely.
const MIN = 60_000;
const H = 60 * MIN;
const T0 = Date.parse('2026-11-23T12:00:00Z');
const wsId = () => `ws-${randomUUID().slice(0, 8)}`;
const add = (workspaceId: string, when: string, extra: Partial<Parameters<typeof addReminder>[0]> = {}, now = T0) =>
  addReminder({ workspaceId, orchestratorId: null, title: 'Check', task: `Look at ${when}`, when, timezone: 'UTC', createdBy: 'test', ...extra }, now);

/**
 * A scheduler whose deliveries land in an array. A tick runs every due reminder in the db, other tests' included, so
 * only deliveries to `ws` are recorded.
 */
function harness(ws: string, workspaceIds: string[] = []) {
  const sent: { workspaceId: string; text: string; id: string }[] = [];
  let changes = 0;
  const s = new ReminderScheduler({
    deliver: (workspaceId, text, r) => void (workspaceId === ws && sent.push({ workspaceId, text, id: r.id })),
    workspaceIds: () => workspaceIds,
    sessionName: (id) => (id === 'o-1' ? 'Billing fix' : null),
    changed: () => changes++,
  });
  return { s, sent, changes: () => changes };
}

test('a reminder "in 1m" fires once, at the right tick, through the scheduler', async () => {
  const ws = wsId();
  const { reminder } = add(ws, 'in 1m', { title: 'Ping', task: 'look at PR #12' });
  const { s, sent, changes } = harness(ws);
  await s.tick(T0 + 30_000);
  assert.equal(sent.length, 0, 'not due at +30 s');
  await s.tick(T0 + 61_000);
  assert.deepEqual(sent, [{ workspaceId: ws, text: 'Ping: look at PR #12', id: reminder.id }]);
  assert.equal(changes(), 1);
  await s.tick(T0 + 5 * MIN);
  assert.equal(sent.length, 1, 'not delivered again');
  const after = getReminder(reminder.id)!;
  assert.equal(after.status, 'done');
  assert.equal(after.nextAt, null);
  assert.equal(after.runs, 1);
  assert.equal(after.lastAt, T0 + 61_000);
});

test('a recurring reminder advances after it fires', async () => {
  const ws = wsId();
  const { reminder } = add(ws, 'every 30m', { orchestratorId: 'o-1', title: 'Billing', task: 'is it moving?' });
  assert.equal(reminder.nextAt, T0 + 30 * MIN);
  const { s, sent } = harness(ws);
  await s.tick(T0 + 31 * MIN);
  assert.equal(sent.length, 1);
  assert.equal(sent[0]!.text, 'Billing: is it moving? (about "Billing fix" [o-1])');
  const r = getReminder(reminder.id)!;
  assert.equal(r.status, 'active');
  assert.equal(r.nextAt, T0 + 61 * MIN, 'counted from the run, not from the old slot');
  assert.equal(r.runs, 1);
  await s.tick(T0 + 40 * MIN);
  assert.equal(sent.length, 1);
});

test('a target that is gone still says which one', () => {
  const { s } = harness('none');
  const { reminder } = add(wsId(), 'in 1h', { orchestratorId: 'o-gone', title: 'T', task: 'x' });
  assert.equal(s.text(reminder), 'T: x (about [o-gone])');
});

test('catch-up after downtime: fires once, then reschedules from now', async () => {
  const ws = wsId();
  const { reminder } = add(ws, 'every 1h');
  // The server was down for 10 hours: nine slots were missed.
  const later = T0 + 10 * H;
  const { s, sent } = harness(ws);
  await s.tick(later);
  await s.tick(later + 30_000);
  assert.equal(sent.length, 1, 'missed runs collapse into one');
  const r = getReminder(reminder.id)!;
  assert.equal(r.nextAt, later + H);
  assert.equal(r.runs, 1);
});

test('fire(): one-off → done; recurring → next from now', () => {
  const { reminder: o } = add(wsId(), 'in 2h');
  const done = fire(o, T0 + 3 * H);
  assert.equal(done.status, 'done');
  assert.equal(done.nextAt, null);
  assert.equal(done.runs, 1);
  const { reminder: r } = add(wsId(), 'every weekday at 10am');
  // Fired on Friday at 11:00 (an hour late) → Monday 10:00.
  const next = fire(r, Date.parse('2026-11-27T11:00:00Z'));
  assert.equal(next.status, 'active');
  assert.equal(next.nextAt, Date.parse('2026-11-30T10:00:00Z'));
  // Pure: the input is untouched.
  assert.equal(r.runs, 0);
});

test('dedupe returns the identical active one', () => {
  const ws = wsId();
  const a = add(ws, 'every 2h', { task: 'Check   the Billing session' });
  const b = add(ws, 'every  2h', { task: 'check the billing SESSION' });
  assert.equal(a.deduped, false);
  assert.equal(b.deduped, true);
  assert.equal(b.reminder.id, a.reminder.id);
  // A different target is not a duplicate, nor is one after the first is cancelled.
  assert.equal(add(ws, 'every 2h', { task: 'check the billing session', orchestratorId: 'o-1' }).deduped, false);
  cancelReminder(a.reminder.id);
  assert.equal(add(ws, 'every 2h', { task: 'check the billing session' }).deduped, false);
});

test(`at most ${RECURRING_CAP} recurring reminders per Workspace (one-offs and the built-in don't count)`, () => {
  const ws = wsId();
  ensureBuiltins([ws], T0);
  for (let i = 0; i < RECURRING_CAP; i++) add(ws, `every ${i + 1}h`, { task: `task ${i}` });
  assert.throws(() => add(ws, 'every 11h', { task: 'one too many' }), ReminderError);
  assert.equal(add(ws, 'in 3d', { task: 'a one-off is fine' }).deduped, false);
  // Cancelling one frees a slot.
  const first = listReminders(ws, true).find((r) => r.task === 'task 0')!;
  cancelReminder(first.id);
  assert.equal(add(ws, 'every 11h', { task: 'now it fits' }).deduped, false);
});

test('recurring floor is 15 minutes, overridable by env', () => {
  const ws = wsId();
  assert.throws(() => add(ws, 'every 10m'), /at most every 15 minutes/);
  assert.throws(() => add(ws, '*/5 * * * *'), ReminderError);
  assert.equal(add(ws, 'every 15m').deduped, false);
  process.env.SHEPHRD_REMINDER_MIN_EVERY_MS = '60000';
  try {
    assert.equal(add(ws, 'every 2m').deduped, false);
  } finally {
    delete process.env.SHEPHRD_REMINDER_MIN_EVERY_MS;
  }
  // Rescheduling is held to the floor too.
  const { reminder } = add(ws, 'every 1h', { task: 'resched' });
  assert.throws(() => updateReminder(reminder.id, { when: 'every 5m' }, T0), ReminderError);
});

test('bad when and unknown timezone are ScheduleErrors', () => {
  assert.throws(() => add(wsId(), 'whenever'), ScheduleError);
  assert.throws(() => add(wsId(), 'yesterday 9am'), ScheduleError);
  assert.throws(() => add(wsId(), 'in 1h', { timezone: 'Nowhere/Land' }), ScheduleError);
});

test('cancel: a normal reminder is cancelled and never fires', async () => {
  const ws = wsId();
  const { reminder } = add(ws, 'in 1m');
  const c = cancelReminder(reminder.id)!;
  assert.equal(c.status, 'cancelled');
  assert.equal(c.nextAt, null);
  const { s, sent } = harness(ws);
  await s.tick(T0 + 5 * MIN);
  assert.equal(sent.length, 0);
  assert.equal(cancelReminder('rm-nope'), null);
  assert.equal(scheduledItems(ws).reminders.length, 0);
});

test('snooze: a one-off moves to the snoozed time', async () => {
  const ws = wsId();
  const { reminder } = add(ws, 'in 1m');
  const z = snoozeReminder(reminder.id, '1h', T0)!;
  assert.equal(z.nextAt, T0 + H);
  const { s, sent } = harness(ws);
  await s.tick(T0 + 2 * MIN);
  assert.equal(sent.length, 0);
  await s.tick(T0 + H);
  assert.equal(sent.length, 1);
  assert.equal(getReminder(reminder.id)!.status, 'done');
  // A moment works too, and a recurring `for` does not.
  const { reminder: b } = add(ws, 'in 1m', { task: 'moment' });
  assert.equal(snoozeReminder(b.id, 'tomorrow 9am', T0)!.nextAt, Date.parse('2026-11-24T09:00:00Z'));
  assert.throws(() => snoozeReminder(b.id, 'every 2h', T0), ReminderError);
  assert.equal(snoozeReminder('rm-nope', '1h', T0), null);
});

test('snooze: a recurring one resumes its schedule after the snoozed run', async () => {
  const ws = wsId();
  const { reminder } = add(ws, 'every 1h');
  snoozeReminder(reminder.id, '3h', T0);
  assert.equal(getReminder(reminder.id)!.nextAt, T0 + 3 * H);
  const { s, sent } = harness(ws);
  await s.tick(T0 + H + MIN);
  assert.equal(sent.length, 0, 'the 1h slot is snoozed');
  await s.tick(T0 + 3 * H);
  assert.equal(sent.length, 1);
  assert.equal(getReminder(reminder.id)!.nextAt, T0 + 4 * H, 'back to every 1h');
});

test('ensureBuiltins: exactly one 2h health check and one 30m PR-ready check per Workspace, shown in the Scheduled list', () => {
  const [a, b] = [wsId(), wsId()];
  assert.equal(ensureBuiltins([a, b], T0), 4);
  assert.equal(ensureBuiltins([a, b], T0 + MIN), 0);
  for (const ws of [a, b]) {
    const items = scheduledItems(ws);
    assert.equal(items.reminders.length, 2);
    const p = items.reminders.find((r) => r.builtin === 'pr-ready')!;
    assert.equal(p.title, PR_READY_CHECK.title);
    assert.deepEqual(p.schedule, { kind: 'every', everyMs: 30 * MIN });
    assert.match(p.task, /Never merge/);
    const h = items.reminders.find((r) => r.builtin === 'health')!;
    assert.equal(h.builtin, 'health');
    assert.equal(h.title, HEALTH_CHECK.title);
    assert.equal(h.task, HEALTH_CHECK.task);
    assert.equal(h.when, 'every 2h');
    assert.deepEqual(h.schedule, { kind: 'every', everyMs: 2 * H });
    assert.equal(h.createdBy, 'shephrd');
    assert.equal(h.enabled, true);
    assert.equal(h.nextAt, T0 + 2 * H);
    assert.deepEqual(items.routines, []);
  }
});

test('the built-in pauses instead of cancelling, resumes, reschedules, and is never recreated', () => {
  const ws = wsId();
  ensureBuiltins([ws], T0);
  const h = scheduledItems(ws).reminders.find((r) => r.builtin === 'health')!;
  const pr = scheduledItems(ws).reminders.find((r) => r.builtin === 'pr-ready')!;
  const paused = cancelReminder(h.id)!;
  assert.equal(paused.status, 'active');
  assert.equal(paused.enabled, false);
  assert.equal(paused.nextAt, null);
  assert.equal(ensureBuiltins([ws], T0 + H), 0, 'a paused built-in is not recreated');
  // Still listed, paused, last.
  const { reminder: other } = add(ws, 'in 3h');
  assert.deepEqual(scheduledItems(ws).reminders.map((r) => r.id), [pr.id, other.id, h.id]);
  // The PR-ready check pauses the same way.
  assert.equal(cancelReminder(pr.id)!.enabled, false);
  assert.equal(ensureBuiltins([ws], T0 + H), 0);
  const resumed = updateReminder(h.id, { enabled: true }, T0 + H)!;
  assert.equal(resumed.enabled, true);
  assert.equal(resumed.nextAt, T0 + 3 * H);
  const every4 = updateReminder(h.id, { when: 'every 4h' }, T0 + H)!;
  assert.deepEqual(every4.schedule, { kind: 'every', everyMs: 4 * H });
  assert.equal(every4.when, 'every 4h');
  assert.equal(every4.nextAt, T0 + 5 * H);
  // Only the built-in can be paused.
  assert.throws(() => updateReminder(other.id, { enabled: false }, T0), ReminderError);
  assert.equal(updateReminder('rm-nope', { enabled: true }), null);
});

test('a built-in without a handler fires silently and reschedules; with one, only its message is delivered', async () => {
  const ws = wsId();
  const { s, sent, changes } = harness(ws, [ws]);
  await s.tick(T0);
  assert.equal(changes(), 1, 'creating the built-in publishes state');
  const h = scheduledItems(ws).reminders.find((r) => r.builtin === 'health')!;
  // Only the health check here: the PR-ready check is paused for this test.
  cancelReminder(scheduledItems(ws).reminders.find((r) => r.builtin === 'pr-ready')!.id);
  await s.tick(T0 + 2 * H);
  assert.equal(sent.length, 0);
  let r = getReminder(h.id)!;
  assert.equal(r.lastResult, 'no handler');
  assert.equal(r.nextAt, T0 + 4 * H);
  assert.equal(r.runs, 1);

  const calls: Reminder[] = [];
  setBuiltinHandler('health', async (x) => {
    if (x.workspaceId !== ws) return null; // other tests' health checks
    calls.push(x);
    return calls.length === 1 ? { message: 'Billing fix went from moving to stuck.', summary: '2 moving · 1 stuck' } : null;
  });
  try {
    await s.tick(T0 + 4 * H);
    assert.deepEqual(sent.map((x) => x.text), ['Session health check: Billing fix went from moving to stuck.']);
    r = getReminder(h.id)!;
    assert.equal(r.lastResult, '2 moving · 1 stuck');
    await s.tick(T0 + 6 * H);
    assert.equal(sent.length, 1, 'null = nothing changed = silent');
    assert.equal(getReminder(h.id)!.lastResult, 'no changes');
    assert.equal(calls.length, 2);
  } finally {
    setBuiltinHandler('health', null);
  }
});

test('scheduledItems: soonest first, paused last; inactive ones left out', () => {
  const ws = wsId();
  const late = add(ws, 'in 5h').reminder;
  const soon = add(ws, 'in 1h').reminder;
  const gone = add(ws, 'in 2h').reminder;
  cancelReminder(gone.id);
  assert.deepEqual(scheduledItems(ws).reminders.map((r) => r.id), [soon.id, late.id]);
  // listReminders keeps everything, newest first.
  assert.deepEqual(new Set(listReminders(ws).map((r) => r.id)), new Set([late.id, soon.id, gone.id]));
});
