import type { ReminderSchedule } from '@shephrd/shared';

/**
 * Reminder schedules: what the Workspace agent (or the app) writes in a reminder's `when`, parsed into a
 * `ReminderSchedule`, and the next time one fires. Pure (no clock, no I/O): every function takes `now` and an IANA
 * timezone, so tests pin both.
 *
 * - One-off: a duration ("3d", "in 2h30m", "90 minutes"), a day and time ("tomorrow 9am", "monday 10:30", "today 5pm",
 *   "9am" = the next 9:00), or a date ("2026-12-01 09:00", local to the timezone; or ISO with Z/offset).
 * - Interval: "every 6h", "every 30m".
 * - Cron: five fields ("0 10 * * 1-5", optionally prefixed `cron`), or words that become one: "every day at 10am",
 *   "every weekday at 10am", "weekdays 9:30", "every monday 9am", "every mon,thu at 17:00".
 */

const MINUTE = 60_000;
const UNIT_MS: Record<string, number> = { s: 1000, m: MINUTE, h: 60 * MINUTE, d: 24 * 60 * MINUTE, w: 7 * 24 * 60 * MINUTE };
const UNIT_RE = String.raw`(s|secs?|seconds?|m|mins?|minutes?|h|hrs?|hours?|d|days?|w|wks?|weeks?)`;
const DAYS = ['sun', 'mon', 'tue', 'wed', 'thu', 'fri', 'sat'];
const MONTHS = ['jan', 'feb', 'mar', 'apr', 'may', 'jun', 'jul', 'aug', 'sep', 'oct', 'nov', 'dec'];

export class ScheduleError extends Error {}

/** The server's own timezone, the default when the agent gives none. */
export const localTimezone = () => Intl.DateTimeFormat().resolvedOptions().timeZone || 'UTC';

export function validTimezone(tz: string): boolean {
  try {
    new Intl.DateTimeFormat('en-US', { timeZone: tz });
    return true;
  } catch {
    return false;
  }
}

// ---- Durations --------------------------------------------------------------------------------

/** "3d", "2h30m", "1 day 4 hours", "90 minutes" → ms; null when the text isn't only a duration. */
export function parseDuration(text: string): number | null {
  const s = text.trim().toLowerCase().replace(/^in\s+/, '');
  if (!s) return null;
  const part = new RegExp(String.raw`(\d+(?:\.\d+)?)\s*${UNIT_RE}(?![a-z])`, 'g');
  let total = 0;
  let rest = s;
  for (const m of s.matchAll(part)) {
    total += Number(m[1]) * UNIT_MS[m[2]![0]!]!;
    rest = rest.replace(m[0], '');
  }
  if (total <= 0 || rest.replace(/[\s,]|and/g, '') !== '') return null;
  return Math.round(total);
}

// ---- Wall-clock time in a timezone ----------------------------------------------------------------

interface Wall {
  y: number;
  mo: number; // 1-12
  d: number;
  h: number;
  mi: number;
  dow: number; // 0 = Sunday
}

const formatters = new Map<string, Intl.DateTimeFormat>();
function wall(ms: number, tz: string): Wall {
  let f = formatters.get(tz);
  if (!f) {
    f = new Intl.DateTimeFormat('en-US', { timeZone: tz, hourCycle: 'h23', year: 'numeric', month: 'numeric', day: 'numeric', hour: 'numeric', minute: 'numeric', weekday: 'short' });
    formatters.set(tz, f);
  }
  const p: Record<string, string> = {};
  for (const x of f.formatToParts(ms)) p[x.type] = x.value;
  return { y: +p.year!, mo: +p.month!, d: +p.day!, h: +p.hour! % 24, mi: +p.minute!, dow: DAYS.indexOf(p.weekday!.slice(0, 3).toLowerCase()) };
}

/** The UTC instant of a wall-clock time in `tz` (DST gaps resolve forward, overlaps to the first). */
export function zonedTime(y: number, mo: number, d: number, h: number, mi: number, tz: string): number {
  const guess = Date.UTC(y, mo - 1, d, h, mi);
  const offset = (ms: number) => {
    const w = wall(ms, tz);
    return Date.UTC(w.y, w.mo - 1, w.d, w.h, w.mi) - Math.floor(ms / MINUTE) * MINUTE;
  };
  const o1 = offset(guess);
  let t = guess - o1;
  const o2 = offset(t);
  if (o2 !== o1) t = guess - o2;
  return t;
}

/** A short local time for people and the agent: "Tue, Nov 24, 9:00 AM". */
export function formatAt(ms: number, tz: string): string {
  return new Date(ms).toLocaleString('en-US', { timeZone: tz, weekday: 'short', month: 'short', day: 'numeric', hour: 'numeric', minute: '2-digit' });
}

/** "9am", "9:30", "17:00", "5.30pm" → [hour, minute]. */
function parseClock(s: string): [number, number] | null {
  const m = s.trim().match(/^(\d{1,2})(?:[:.](\d{2}))?\s*(am|pm)?$/);
  if (!m) return null;
  let h = Number(m[1]);
  const mi = Number(m[2] ?? 0);
  if (m[3]) {
    if (h < 1 || h > 12) return null;
    h = (h % 12) + (m[3] === 'pm' ? 12 : 0);
  } else if (!m[2] && h > 23) return null;
  if (h > 23 || mi > 59) return null;
  return [h, mi];
}

const dayIndex = (s: string) => DAYS.indexOf(s.slice(0, 3));
const DAY_WORD = String.raw`(?:sun|mon|tue|wed|thu|fri|sat)[a-z]*`;

/**
 * "tomorrow 9am", "monday at 10:30", "today 5pm", "9am", "2026-12-01 09:00" → an instant. May be in the past ("today
 * 8am" at noon, a past date): the caller rejects that with a clear reason.
 */
function parseMoment(text: string, now: number, tz: string): number | null {
  const s = text.trim().toLowerCase();
  // An explicit instant: ISO with Z or an offset.
  if (/^\d{4}-\d{2}-\d{2}t[\d:.]+(z|[+-]\d{2}:?\d{2})$/.test(s)) {
    const t = Date.parse(text.trim().toUpperCase());
    return Number.isFinite(t) ? t : null;
  }
  // A local date, with an optional time (default 09:00).
  const date = s.match(/^(\d{4})-(\d{2})-(\d{2})(?:[ t](?:at\s+)?(.+))?$/);
  if (date) {
    const clock = date[4] ? parseClock(date[4]) : [9, 0];
    if (!clock) return null;
    const [y, mo, d] = [+date[1]!, +date[2]!, +date[3]!];
    // Reject dates that Date.UTC would roll over ("2026-02-30").
    const check = new Date(Date.UTC(y, mo - 1, d));
    if (check.getUTCMonth() !== mo - 1 || check.getUTCDate() !== d) return null;
    return zonedTime(y, mo, d, clock[0]!, clock[1]!, tz);
  }
  const m = s.match(new RegExp(String.raw`^(?:(today|tonight|tomorrow|(?:next\s+)?${DAY_WORD})\s*)?(?:at\s+)?(\d{1,2}(?:[:.]\d{2})?\s*(?:am|pm)?)?$`));
  if (!m || (!m[1] && !m[2])) return null;
  const clock = m[2] ? parseClock(m[2]) : m[1] === 'tonight' ? ([20, 0] as [number, number]) : ([9, 0] as [number, number]);
  if (!clock) return null;
  const today = wall(now, tz);
  const at = (addDays: number) => {
    const base = new Date(Date.UTC(today.y, today.mo - 1, today.d + addDays));
    return zonedTime(base.getUTCFullYear(), base.getUTCMonth() + 1, base.getUTCDate(), clock[0], clock[1], tz);
  };
  const day = m[1];
  if (!day) {
    const t = at(0);
    return t > now ? t : at(1);
  }
  if (day === 'today' || day === 'tonight') return at(0);
  if (day === 'tomorrow') return at(1);
  const target = dayIndex(day.replace(/^next\s+/, ''));
  if (target < 0) return null;
  let add = (target - today.dow + 7) % 7;
  if (add === 0 && (day.startsWith('next') || at(0) <= now)) add = 7;
  return at(add);
}

// ---- Cron ---------------------------------------------------------------------------------------

interface Cron {
  minute: Set<number>;
  hour: Set<number>;
  dom: Set<number>;
  month: Set<number>;
  dow: Set<number>;
  domAny: boolean;
  dowAny: boolean;
}

function cronField(field: string, min: number, max: number, names?: string[]): Set<number> {
  const out = new Set<number>();
  const num = (v: string) => {
    const i = names ? names.indexOf(v.slice(0, 3)) : -1;
    const n = i >= 0 ? i + (min === 1 ? 1 : 0) : v === '' ? NaN : Number(v);
    if (!Number.isInteger(n)) throw new ScheduleError(`bad cron value "${v}"`);
    return n;
  };
  for (const part of field.toLowerCase().split(',')) {
    const [range, stepText] = part.split('/');
    const step = stepText === undefined ? 1 : Number(stepText);
    if (!Number.isInteger(step) || step < 1) throw new ScheduleError(`bad cron step "${part}"`);
    let lo: number;
    let hi: number;
    if (range === '*') [lo, hi] = [min, max];
    else if (range!.includes('-')) {
      const [a, b] = range!.split('-');
      [lo, hi] = [num(a!), num(b!)];
    } else {
      lo = num(range!);
      hi = stepText === undefined ? lo : max;
    }
    if (lo < min || hi > max || lo > hi) throw new ScheduleError(`cron value out of range in "${field}"`);
    for (let v = lo; v <= hi; v += step) out.add(v);
  }
  return out;
}

export function parseCron(expr: string): Cron {
  const f = expr.trim().split(/\s+/);
  if (f.length !== 5) throw new ScheduleError('cron needs five fields: minute hour day-of-month month day-of-week');
  const dow = cronField(f[4]!, 0, 7, DAYS);
  if (dow.has(7)) {
    dow.delete(7);
    dow.add(0);
  }
  return {
    minute: cronField(f[0]!, 0, 59),
    hour: cronField(f[1]!, 0, 23),
    dom: cronField(f[2]!, 1, 31),
    month: cronField(f[3]!, 1, 12, MONTHS),
    dow,
    domAny: f[2] === '*',
    dowAny: f[4] === '*',
  };
}

/** The first minute strictly after `after` that matches `expr` in `tz`. Standard cron: a restricted day-of-month and day-of-week match either. */
export function nextCron(expr: string, after: number, tz: string): number {
  const c = parseCron(expr);
  let t = Math.floor(after / MINUTE) * MINUTE + MINUTE;
  const limit = after + 4 * 366 * 24 * 60 * MINUTE;
  while (t < limit) {
    const w = wall(t, tz);
    const dom = c.dom.has(w.d);
    const dow = c.dow.has(w.dow);
    const dayOk = c.month.has(w.mo) && (c.domAny && c.dowAny ? true : c.domAny ? dow : c.dowAny ? dom : dom || dow);
    // A wrong day jumps to 23:00 (not midnight) and then steps by the hour: on a 23-hour DST day a jump of wall minutes
    // to midnight would overshoot into 01:00 and skip a match in the first hour of the next day.
    if (!dayOk) t += (w.h < 23 ? (22 - w.h) * 60 + (60 - w.mi) : 60 - w.mi) * MINUTE;
    else if (!c.hour.has(w.h)) t += (60 - w.mi) * MINUTE;
    else if (!c.minute.has(w.mi)) t += MINUTE;
    else return t;
  }
  throw new ScheduleError(`cron "${expr}" never fires`);
}

/** "every weekday at 10am" → "0 10 * * 1-5"; null when the words aren't a recurring day-and-time. */
function wordsToCron(s: string): string | null {
  // Longer alternatives first ("weekdays" before "weekday"), and the time must be its own word, so "weekdays at 10am"
  // never reads as "weekday" + "s at 10am".
  const m = s.match(new RegExp(String.raw`^(?:every\s+)?(daily|days?|weekdays?|weekends?|(?:${DAY_WORD})(?:\s*(?:,|and)\s*${DAY_WORD})*)(?:\s+(?:at\s+)?(.+))?$`));
  if (!m) return null;
  const clock = m[2] ? parseClock(m[2]) : [9, 0];
  if (!clock) return null;
  const which = m[1]!;
  const dow =
    which.startsWith('day') || which === 'daily'
      ? '*'
      : which.startsWith('weekday')
        ? '1-5'
        : which.startsWith('weekend')
          ? '0,6'
          : which
              .split(/\s*(?:,|and)\s*/)
              .map(dayIndex)
              .join(',');
  if (dow.split(',').some((d) => d === '-1')) return null;
  return `${clock[1]} ${clock[0]} * * ${dow}`;
}

// ---- The public surface ---------------------------------------------------------------------------

const HINT = `try "3d", "in 2h", "tomorrow 9am", "every 6h", "every weekday at 10am" or a cron like "0 10 * * 1-5"`;

/**
 * Parse `when` into a schedule. Throws `ScheduleError` with a plain reason. `daily`/`weekdays` and other recurring words
 * need "every" or a plural so "monday 10am" stays one-off.
 */
export function parseSchedule(when: string, now: number, tz: string): ReminderSchedule {
  if (!validTimezone(tz)) throw new ScheduleError(`unknown timezone "${tz}"`);
  const s = when.trim().toLowerCase().replace(/\s+/g, ' ');
  if (!s) throw new ScheduleError('when is required');

  // Five cron-shaped words. A duration can look like that too ("2 days 3 hours 4m"), so a cron that fails to parse
  // falls through, and its error is only reported when nothing else reads the text either.
  let cronError: ScheduleError | null = null;
  const cronText = s.replace(/^cron\s+/, '');
  if (/^[\d*,/\-a-z]+( [\d*,/\-a-z]+){4}$/.test(cronText) && /[\d*]/.test(cronText.split(' ')[0]!)) {
    try {
      parseCron(cronText);
      nextCron(cronText, now, tz);
      return { kind: 'cron', expr: cronText };
    } catch (err) {
      if (!(err instanceof ScheduleError)) throw err;
      cronError = err;
    }
  }

  const every = s.match(/^every (.+)$/);
  if (every) {
    // "every hour" → "1 hour".
    const ms = parseDuration(every[1]!.replace(/^(?=[a-z])/, '1 '));
    if (ms) return { kind: 'every', everyMs: ms };
  }
  if (every || /^(daily|weekdays|weekends)\b/.test(s)) {
    const cron = wordsToCron(s);
    if (cron) return { kind: 'cron', expr: cron };
    throw new ScheduleError(`can't read the recurring schedule "${when}"; try "every 6h", "every weekday at 10am" or a cron like "0 10 * * 1-5"`);
  }

  const ms = parseDuration(s);
  if (ms) return { kind: 'once', at: now + ms };
  const at = parseMoment(s, now, tz);
  if (at !== null) {
    if (at <= now) throw new ScheduleError(`"${when}" is in the past`);
    return { kind: 'once', at };
  }
  if (cronError) throw new ScheduleError(`${cronError.message} in "${when}"`);
  throw new ScheduleError(`can't read "${when}"; ${HINT}`);
}

/**
 * When a schedule fires next, strictly after `after`; null when a one-off's moment is not after it. Recurring schedules
 * count from `after`, so runs missed while the server was down collapse into the one that fires now.
 */
export function nextRun(s: ReminderSchedule, after: number, tz: string): number | null {
  if (s.kind === 'once') return s.at > after ? s.at : null;
  if (s.kind === 'every') return after + s.everyMs;
  return nextCron(s.expr, after, tz);
}

export const isRecurring = (s: ReminderSchedule) => s.kind !== 'once';

/** The shortest gap between two runs, for the recurring floor (an `every` is its interval; cron is sampled). */
export function minGap(s: ReminderSchedule, now: number, tz: string): number {
  if (s.kind === 'once') return Infinity;
  if (s.kind === 'every') return s.everyMs;
  let t = nextCron(s.expr, now, tz);
  let gap = Infinity;
  for (let i = 0; i < 8; i++) {
    const n = nextCron(s.expr, t, tz);
    gap = Math.min(gap, n - t);
    t = n;
  }
  return gap;
}

/** "every 6h", "every 90m", "cron 0 10 * * 1-5", "once" — for the agent's context and the app. */
export function describeSchedule(s: ReminderSchedule): string {
  if (s.kind === 'once') return 'once';
  if (s.kind === 'cron') return `cron ${s.expr}`;
  const h = s.everyMs / 3_600_000;
  return h >= 1 && Number.isInteger(h) ? `every ${h}h` : `every ${Math.round(s.everyMs / MINUTE)}m`;
}
