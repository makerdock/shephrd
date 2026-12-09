import { after, before, describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import http from 'node:http';
import type { AddressInfo } from 'node:net';
import express from 'express';
import type { SchedulerKind } from '@shephrd/shared';
import { ReminderScheduler, addReminder, cancelReminder, scheduledItems, setBuiltinHandler } from './reminders.ts';
import { KEEP_RUNS, MAX_TEXT, cancelOpenRuns, failInterruptedRuns, finishRun, lastRun, listRuns, recordRun, startRun } from './scheduler-runs.ts';
import { schedulerRunsRouter } from './scheduler-runs-routes.ts';

// Runs under `npm test` (a temp SHEPHRD_DATA_DIR). Each test uses its own item ids, so they share the db safely.
const T0 = Date.parse('2026-11-23T12:00:00Z');
const id = () => `rm-${randomUUID().slice(0, 8)}`;
const start = (itemId: string, workspaceId = 'ws-1', kind: SchedulerKind = 'reminder') => startRun({ kind, itemId, workspaceId }, T0);

describe('storage', () => {
  it('records a run as fired, then finishes it with its duration and text', () => {
    const item = id();
    const run = start(item);
    assert.deepEqual({ ...lastRun('reminder', item)!, id: 0 }, {
      id: 0, kind: 'reminder', itemId: item, workspaceId: 'ws-1', startedAt: T0, finishedAt: null, status: 'fired', trigger: 'schedule', durationMs: null, text: null, truncated: false,
    });
    finishRun(run, 'ok', ' delivered ', T0 + 1500);
    const done = lastRun('reminder', item)!;
    assert.equal(done.status, 'ok');
    assert.equal(done.durationMs, 1500);
    assert.equal(done.finishedAt, T0 + 1500);
    assert.equal(done.text, 'delivered');
  });

  it('keeps the first outcome: a finished or cancelled run is not overwritten', () => {
    const item = id();
    const run = start(item);
    cancelOpenRuns('reminder', item, T0 + 10);
    finishRun(run, 'ok', 'late', T0 + 20);
    const r = lastRun('reminder', item)!;
    assert.equal(r.status, 'cancelled');
    assert.equal(r.durationMs, 10);
    assert.equal(r.text, null);
  });

  it('truncates a huge error to 4 KB and says so', () => {
    const item = id();
    finishRun(start(item), 'failed', 'x'.repeat(50_000), T0 + 1);
    const r = lastRun('reminder', item)!;
    assert.equal(r.text!.length, MAX_TEXT);
    assert.equal(r.truncated, true);
    recordRun({ kind: 'reminder', itemId: item, workspaceId: 'ws-1' }, 'ok', 'short', T0 + 2);
    assert.equal(lastRun('reminder', item)!.truncated, false);
  });

  it('trims each item to its newest 50 runs and leaves other items alone', () => {
    const a = id();
    const b = id();
    for (let i = 0; i < 3; i++) start(b);
    for (let i = 0; i < KEEP_RUNS + 7; i++) recordRun({ kind: 'reminder', itemId: a, workspaceId: 'ws-1' }, 'ok', `run ${i}`, T0 + i);
    const all = listRuns('reminder', a, { limit: KEEP_RUNS });
    assert.equal(all.runs.length, KEEP_RUNS);
    assert.equal(all.nextBefore, null);
    assert.equal(all.runs[0]!.text, `run ${KEEP_RUNS + 6}`);
    assert.equal(all.runs.at(-1)!.text, 'run 7');
    assert.equal(listRuns('reminder', b).runs.length, 3);
  });

  it('pages newest first with a cursor, and keeps kinds apart', () => {
    const item = id();
    for (let i = 0; i < 5; i++) recordRun({ kind: 'routine', itemId: item, workspaceId: 'ws-1' }, 'ok', `n${i}`, T0 + i);
    const p1 = listRuns('routine', item, { limit: 2 });
    assert.deepEqual(p1.runs.map((r) => r.text), ['n4', 'n3']);
    const p2 = listRuns('routine', item, { limit: 2, before: p1.nextBefore! });
    assert.deepEqual(p2.runs.map((r) => r.text), ['n2', 'n1']);
    const p3 = listRuns('routine', item, { limit: 2, before: p2.nextBefore! });
    assert.deepEqual(p3.runs.map((r) => r.text), ['n0']);
    assert.equal(p3.nextBefore, null);
    assert.equal(listRuns('reminder', item).runs.length, 0);
  });

  it('marks runs a dead process left in flight as failed', () => {
    const item = id();
    startRun({ kind: 'reminder', itemId: item, workspaceId: 'ws-1' }, T0);
    assert.ok(failInterruptedRuns(T0 + 5000) >= 1);
    const r = lastRun('reminder', item)!;
    assert.equal(r.status, 'failed');
    assert.match(r.text!, /interrupted/);
    assert.equal(r.durationMs, 5000);
  });
});

describe('the reminder scheduler logs its runs', () => {
  const sched = (deliver: (ws: string, text: string) => void) => new ReminderScheduler({ deliver, workspaceIds: () => [] });
  const mk = (ws: string, when: string, extra = {}) =>
    addReminder({ workspaceId: ws, orchestratorId: null, title: 'Ping', task: `look ${when}`, when, timezone: 'UTC', createdBy: 'test', ...extra }, T0).reminder;

  it('a delivered reminder logs one ok run, and shows as the item\'s last run', async () => {
    const ws = `ws-${randomUUID().slice(0, 8)}`;
    const r = mk(ws, 'every 1h');
    await sched(() => {}).tick(T0 + 61 * 60_000);
    const runs = listRuns('reminder', r.id).runs;
    assert.equal(runs.length, 1);
    assert.equal(runs[0]!.status, 'ok');
    assert.equal(runs[0]!.trigger, 'schedule');
    assert.equal(runs[0]!.workspaceId, ws);
    assert.match(runs[0]!.text!, /Ping: look every 1h/);
    assert.equal(scheduledItems(ws).reminders[0]!.lastRun?.id, runs[0]!.id);
  });

  it('a failing delivery logs the error', async () => {
    const ws = `ws-${randomUUID().slice(0, 8)}`;
    const r = mk(ws, 'in 1m');
    await sched((w, _t) => {
      if (w === ws) throw new Error('agent unreachable');
    }).tick(T0 + 2 * 60_000);
    const run = lastRun('reminder', r.id)!;
    assert.equal(run.status, 'failed');
    assert.equal(run.text, 'agent unreachable');
    assert.ok(run.durationMs !== null);
  });

  it('a built-in logs its summary, its error, or a skip when it has no handler', async () => {
    const ws = `ws-${randomUUID().slice(0, 8)}`;
    const r = mk(ws, 'every 2h', { builtin: 'health', title: 'Health' });
    const s = sched(() => {});
    setBuiltinHandler('health', null);
    await s.tick(T0 + 3 * 3600_000);
    assert.equal(lastRun('reminder', r.id)!.status, 'skipped');
    setBuiltinHandler('health', async () => ({ message: null, summary: '3 moving · 1 stuck' }));
    await s.tick(T0 + 6 * 3600_000);
    assert.deepEqual([lastRun('reminder', r.id)!.status, lastRun('reminder', r.id)!.text], ['ok', '3 moving · 1 stuck']);
    setBuiltinHandler('health', async () => {
      throw new Error('boom '.repeat(2000));
    });
    await s.tick(T0 + 9 * 3600_000);
    const failed = lastRun('reminder', r.id)!;
    assert.equal(failed.status, 'failed');
    assert.equal(failed.truncated, true);
    setBuiltinHandler('health', null);
  });

  it('cancelling a reminder while its run is in flight ends that run as cancelled', async () => {
    const ws = `ws-${randomUUID().slice(0, 8)}`;
    const r = mk(ws, 'every 1h', { builtin: 'health' });
    let release!: () => void;
    setBuiltinHandler('health', () => new Promise((res) => (release = () => res('done'))));
    const tick = sched(() => {}).tick(T0 + 2 * 3600_000);
    while (!release) await new Promise((res) => setImmediate(res));
    assert.equal(lastRun('reminder', r.id)!.status, 'fired');
    cancelReminder(r.id);
    release();
    await tick;
    assert.equal(lastRun('reminder', r.id)!.status, 'cancelled');
    setBuiltinHandler('health', null);
  });
});

describe('GET /workspaces/:id/scheduler/:kind/:itemId/runs', () => {
  let server: http.Server;
  let port = 0;
  const item = id();
  const mine = `ws-${randomUUID().slice(0, 8)}`;
  before(async () => {
    for (let i = 0; i < 25; i++) recordRun({ kind: 'reminder', itemId: item, workspaceId: mine }, i % 5 === 0 ? 'failed' : 'ok', `run ${i}`, T0 + i);
    const app = express();
    app.use('/api', schedulerRunsRouter({ hasWorkspace: (w) => w === mine || w === 'other', itemWorkspace: (_k, i) => (i === item ? mine : null) }));
    server = await new Promise<http.Server>((r) => {
      const s = app.listen(0, '127.0.0.1', () => r(s));
    });
    port = (server.address() as AddressInfo).port;
  });
  after(() => server.close());
  const get = async (p: string) => {
    const res = await fetch(`http://127.0.0.1:${port}/api${p}`);
    return { status: res.status, body: (await res.json()) as any };
  };

  it('answers a page of runs newest first, then the rest by nextBefore', async () => {
    const first = await get(`/workspaces/${mine}/scheduler/reminder/${item}/runs`);
    assert.equal(first.status, 200);
    assert.equal(first.body.runs.length, 20);
    assert.equal(first.body.runs[0].text, 'run 24');
    assert.equal(first.body.runs[0].itemId, item);
    const next = await get(`/workspaces/${mine}/scheduler/reminder/${item}/runs?before=${first.body.nextBefore}`);
    assert.equal(next.body.runs.length, 5);
    assert.equal(next.body.nextBefore, null);
    assert.equal(next.body.runs.at(-1).text, 'run 0');
  });

  it('honours limit, and rejects bad input', async () => {
    assert.equal((await get(`/workspaces/${mine}/scheduler/reminder/${item}/runs?limit=3`)).body.runs.length, 3);
    assert.equal((await get(`/workspaces/${mine}/scheduler/reminder/${item}/runs?limit=500`)).status, 400);
    assert.equal((await get(`/workspaces/${mine}/scheduler/reminder/${item}/runs?before=abc`)).status, 400);
    assert.equal((await get(`/workspaces/${mine}/scheduler/cron/${item}/runs`)).status, 400);
  });

  it('404s for an unknown Workspace, an unknown item, or an item of another Workspace', async () => {
    assert.equal((await get(`/workspaces/nope/scheduler/reminder/${item}/runs`)).status, 404);
    assert.equal((await get(`/workspaces/${mine}/scheduler/reminder/rm-missing/runs`)).status, 404);
    assert.equal((await get(`/workspaces/other/scheduler/reminder/${item}/runs`)).status, 404);
  });

  it('an item with no runs yet answers an empty page', async () => {
    const empty = id();
    const app2 = express();
    app2.use(schedulerRunsRouter({ hasWorkspace: () => true, itemWorkspace: () => mine }));
    const s = await new Promise<http.Server>((r) => {
      const x = app2.listen(0, '127.0.0.1', () => r(x));
    });
    const res = await fetch(`http://127.0.0.1:${(s.address() as AddressInfo).port}/workspaces/${mine}/scheduler/routine/${empty}/runs`);
    assert.deepEqual(await res.json(), { runs: [], nextBefore: null });
    s.close();
  });
});

describe('finished items stay listed', () => {
  it('a fired one-off reminder moves to finishedReminders with its last run, and a cancelled one does not', async () => {
    const ws = `ws-${randomUUID().slice(0, 8)}`;
    const once = addReminder({ workspaceId: ws, orchestratorId: null, title: 'Once', task: 'ping', when: 'in 1m', timezone: 'UTC', createdBy: 'test' }, T0).reminder;
    const gone = addReminder({ workspaceId: ws, orchestratorId: null, title: 'Gone', task: 'other', when: 'in 1m', timezone: 'UTC', createdBy: 'test' }, T0).reminder;
    cancelReminder(gone.id);
    assert.equal(scheduledItems(ws).reminders.length, 1);
    await new ReminderScheduler({ deliver: () => {}, workspaceIds: () => [] }).tick(T0 + 2 * 60_000);
    const items = scheduledItems(ws);
    assert.equal(items.reminders.length, 0);
    assert.deepEqual(items.finishedReminders.map((r) => r.id), [once.id]);
    assert.equal(items.finishedReminders[0]!.lastRun?.status, 'ok');
    assert.deepEqual(items.finishedRoutines, []);
  });
});

describe('the routine scheduler logs its runs', () => {
  it('logs a settled check as ok and an expired routine as skipped', async () => {
    const realInterval = globalThis.setInterval;
    globalThis.setInterval = ((fn: () => void, ms: number) => realInterval(fn, ms).unref()) as typeof setInterval;
    const { Routines, addRoutine } = await import('./routines.ts');
    const pinged: string[] = [];
    const fleet = { state: { workspaces: [] }, orchestrators: () => [], publishStateSoon() {} };
    const agents = { get: () => ({ report: (t: string) => void pinged.push(t) }) };
    const routines = new Routines(fleet as never, agents as never, {} as never);
    const run = (r: unknown) => (routines as unknown as { run: (r: unknown) => Promise<void> }).run(r);

    const ws = `ws-${randomUUID().slice(0, 8)}`;
    // Watches a tab that is gone: settles on the first check, without a model call.
    const gone = addRoutine({ workspaceId: ws, orchestratorId: 'o-gone', title: 'Wait', check: { kind: 'question', question: 'is it done?' }, createdBy: 'test' });
    await run(gone);
    const ok = lastRun('routine', gone.id)!;
    assert.equal(ok.status, 'ok');
    assert.equal(ok.kind, 'routine');
    assert.match(ok.text!, /the tab it watched is gone/);
    assert.equal(scheduledItems(ws).routines.length, 0, 'settled, so no longer active');
    assert.deepEqual(scheduledItems(ws).finishedRoutines.map((r) => r.id), [gone.id]);

    const old = addRoutine({ workspaceId: ws, orchestratorId: null, title: 'Old', check: { kind: 'question', question: 'x?' }, hours: 0.1, createdBy: 'test' });
    await run({ ...old, expiresAt: Date.now() - 1 });
    const skipped = lastRun('routine', old.id)!;
    assert.equal(skipped.status, 'skipped');
    assert.match(skipped.text!, /Expired/);
    assert.equal(pinged.length, 2);
    globalThis.setInterval = realInterval;
  });
});
