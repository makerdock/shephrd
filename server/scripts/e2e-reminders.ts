/**
 * End-to-end check of reminders on the real wall clock, the real SQLite store and the real `ReminderScheduler`
 * (the one `Routines` runs every 30 s), across a real process restart. No herdr, no model, no Workspace agent: the
 * delivery function is the only stand-in (in the server it is `agents.get(ws).report(text, 'reminder')`).
 *
 *   npm run e2e:reminders -w @shephrd/server        (about 4 minutes)
 *
 * 1. Process A adds a one-off "in 1m" and a recurring "every 1m" reminder, ticks every 5 s for 75 s: the one-off is
 *    delivered exactly once at ~60 s; the recurring one fires and its next run moves a minute on. Then A exits.
 * 2. The "server" stays down for 130 s, so the recurring reminder misses two runs.
 * 3. Process B starts on the same database: its first tick fires the recurring reminder once (not twice), later ticks
 *    don't fire it again until its new next run, and the one-off never comes back.
 */
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const WS = 'e2e-workspace';
const phase = process.argv[2];

function log(...a: unknown[]) {
  console.log(`[${new Date().toISOString().slice(11, 19)}] ${phase ?? 'main'}:`, ...a);
}

async function child(name: 'a' | 'b', dataDir: string): Promise<void> {
  await new Promise<void>((resolve, reject) => {
    const p = spawn(process.execPath, ['--disable-warning=ExperimentalWarning', import.meta.filename, name], {
      stdio: 'inherit',
      env: { ...process.env, SHEPHRD_DATA_DIR: dataDir, SHEPHRD_REMINDER_MIN_EVERY_MS: '60000' },
    });
    p.on('exit', (code) => (code === 0 ? resolve() : reject(new Error(`phase ${name} failed (exit ${code})`))));
  });
}

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

function check(ok: boolean, what: string) {
  log(`${ok ? 'PASS' : 'FAIL'} ${what}`);
  if (!ok) process.exitCode = 1;
}

if (!phase) {
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'shephrd-e2e-'));
  console.log(`data dir ${dataDir}`);
  await child('a', dataDir);
  log('server down for 130 s (the recurring reminder misses two runs)…');
  await sleep(130_000);
  await child('b', dataDir);
  console.log('e2e reminders: all checks passed');
} else {
  const { addReminder, getReminder, ReminderScheduler } = await import('../src/workspace-agent/reminders.ts');
  const delivered: { at: number; text: string }[] = [];
  const scheduler = new ReminderScheduler({ deliver: (_ws, text) => void delivered.push({ at: Date.now(), text }) });
  const state = path.join(process.env.SHEPHRD_DATA_DIR!, 'e2e.json');

  if (phase === 'a') {
    const t0 = Date.now();
    const once = addReminder({ workspaceId: WS, orchestratorId: null, title: 'Check PostHog', task: 'see what moved in onboarding', when: 'in 1m', createdBy: 'e2e' }).reminder;
    const every = addReminder({ workspaceId: WS, orchestratorId: null, title: 'PR review', task: 'review open PRs', when: 'every 1m', createdBy: 'e2e' }).reminder;
    log(`added ${once.id} (in 1m) and ${every.id} (every 1m)`);
    const firstNext = every.nextAt!;
    while (Date.now() - t0 < 75_000) {
      await scheduler.tick();
      await sleep(5_000);
    }
    const onceHits = delivered.filter((d) => d.text === 'Check PostHog: see what moved in onboarding');
    check(onceHits.length === 1, `one-off delivered exactly once (${onceHits.length}×)`);
    check(onceHits.length === 1 && onceHits[0]!.at - t0 >= 59_000 && onceHits[0]!.at - t0 <= 70_000, `…at ~1 min (${onceHits[0] ? Math.round((onceHits[0].at - t0) / 1000) : '-'} s)`);
    check(getReminder(once.id)!.status === 'done', 'one-off is done');
    const ev = getReminder(every.id)!;
    check(delivered.filter((d) => d.text === 'PR review: review open PRs').length === 1, 'recurring fired once in its first minute');
    check(ev.status === 'active' && ev.runs === 1 && ev.nextAt! >= firstNext + 59_000, `recurring rescheduled: next run ${new Date(ev.nextAt!).toISOString().slice(11, 19)}`);
    fs.writeFileSync(state, JSON.stringify({ once: once.id, every: every.id, nextAt: ev.nextAt }));
  } else {
    const s = JSON.parse(fs.readFileSync(state, 'utf8')) as { once: string; every: string; nextAt: number };
    check(Date.now() - s.nextAt > 60_000, 'restart: the recurring reminder missed at least two runs while down');
    await scheduler.tick();
    const after = getReminder(s.every)!;
    check(delivered.length === 1 && delivered[0]!.text === 'PR review: review open PRs', `catch-up: fired once on startup (${delivered.length} deliveries)`);
    check(after.runs === 2 && after.nextAt! > Date.now(), 'catch-up: next run counted from now, not from the missed slots');
    for (let i = 0; i < 4; i++) {
      await sleep(5_000);
      await scheduler.tick();
    }
    check(delivered.length === 1, `no repeat firing over the next 20 s (${delivered.length} deliveries)`);
    check(getReminder(s.once)!.status === 'done', 'the one-off never comes back');
  }
}
