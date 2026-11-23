import { test } from 'node:test';
import assert from 'node:assert/strict';
import { ScheduleError, describeSchedule, minGap, nextCron, nextRun, parseDuration, parseSchedule } from './schedule.ts';

const MIN = 60_000;
const H = 60 * MIN;
const D = 24 * H;
const at = (iso: string) => Date.parse(iso);
const once = (when: string, now: number, tz = 'UTC') => {
  const s = parseSchedule(when, now, tz);
  assert.equal(s.kind, 'once', `${when} should be one-off`);
  return (s as { at: number }).at;
};

// 2026-11-23 is a Monday.
const MONDAY_NOON_UTC = at('2026-11-23T12:00:00Z');

test('durations', () => {
  assert.equal(parseDuration('3d'), 3 * D);
  assert.equal(parseDuration('in 2h30m'), 2 * H + 30 * MIN);
  assert.equal(parseDuration('90 minutes'), 90 * MIN);
  assert.equal(parseDuration('1 day 4 hours'), D + 4 * H);
  assert.equal(parseDuration('2 hours and 15 mins'), 2 * H + 15 * MIN);
  assert.equal(parseDuration('tomorrow'), null);
  assert.equal(parseDuration('9am'), null);
  const now = MONDAY_NOON_UTC;
  assert.equal(once('3d', now), now + 3 * D);
  assert.equal(once('in 2h30m', now), now + 2 * H + 30 * MIN);
  assert.equal(once('90 minutes', now), now + 90 * MIN);
  // Five words that look like a cron but read as a duration.
  assert.equal(once('2 days 3 hours 4m', now), now + 2 * D + 3 * H + 4 * MIN);
});

test('"tomorrow 9am" is read in the timezone, not UTC', () => {
  // 20:00Z on the 23rd is already 01:30 on the 24th in Kolkata (UTC+5:30): tomorrow is the 25th.
  assert.equal(once('tomorrow 9am', at('2026-11-23T20:00:00Z'), 'Asia/Kolkata'), at('2026-11-25T03:30:00Z'));
  assert.equal(once('tomorrow at 9:15', at('2026-11-23T10:00:00Z'), 'Asia/Kolkata'), at('2026-11-24T03:45:00Z'));
  // New York, across the end of DST (2026-11-01): Saturday is EDT (-4), Sunday morning is EST (-5).
  assert.equal(once('tomorrow 9am', at('2026-10-31T16:00:00Z'), 'America/New_York'), at('2026-11-01T14:00:00Z'));
  // And across the start of DST (2026-03-08): Saturday is EST, Sunday is EDT.
  assert.equal(once('tomorrow 9am', at('2026-03-07T15:00:00Z'), 'America/New_York'), at('2026-03-08T13:00:00Z'));
});

test('weekday names, today, bare times and dates', () => {
  const now = MONDAY_NOON_UTC;
  assert.equal(once('friday 10:30', now), at('2026-11-27T10:30:00Z'));
  assert.equal(once('fri at 5pm', now), at('2026-11-27T17:00:00Z'));
  // Monday at noon: "monday 9am" has passed today, so it is next week; so is "next monday".
  assert.equal(once('monday 9am', now), at('2026-11-30T09:00:00Z'));
  assert.equal(once('monday 3pm', now), at('2026-11-23T15:00:00Z'));
  assert.equal(once('next monday 3pm', now), at('2026-11-30T15:00:00Z'));
  assert.equal(once('wednesday', now), at('2026-11-25T09:00:00Z'));
  assert.equal(once('today 5pm', now), at('2026-11-23T17:00:00Z'));
  assert.equal(once('9am', now), at('2026-11-24T09:00:00Z'));
  assert.equal(once('17:30', now), at('2026-11-23T17:30:00Z'));
  assert.equal(once('2026-12-01 09:00', now, 'America/New_York'), at('2026-12-01T14:00:00Z'));
  assert.equal(once('2026-12-01', now, 'Asia/Kolkata'), at('2026-12-01T03:30:00Z'));
  assert.equal(once('2026-12-01T09:00:00Z', now, 'Asia/Kolkata'), at('2026-12-01T09:00:00Z'));
});

test('recurring words become cron or an interval', () => {
  const now = MONDAY_NOON_UTC;
  assert.deepEqual(parseSchedule('every weekday at 10am', now, 'UTC'), { kind: 'cron', expr: '0 10 * * 1-5' });
  assert.deepEqual(parseSchedule('every weekdays at 10am', now, 'UTC'), { kind: 'cron', expr: '0 10 * * 1-5' });
  assert.deepEqual(parseSchedule('weekdays 9:30', now, 'UTC'), { kind: 'cron', expr: '30 9 * * 1-5' });
  assert.deepEqual(parseSchedule('every day at 10am', now, 'UTC'), { kind: 'cron', expr: '0 10 * * *' });
  assert.deepEqual(parseSchedule('daily at 8pm', now, 'UTC'), { kind: 'cron', expr: '0 20 * * *' });
  assert.deepEqual(parseSchedule('every monday', now, 'UTC'), { kind: 'cron', expr: '0 9 * * 1' });
  assert.deepEqual(parseSchedule('every mon,thu at 17:00', now, 'UTC'), { kind: 'cron', expr: '0 17 * * 1,4' });
  assert.deepEqual(parseSchedule('every 6h', now, 'UTC'), { kind: 'every', everyMs: 6 * H });
  assert.deepEqual(parseSchedule('every 30m', now, 'UTC'), { kind: 'every', everyMs: 30 * MIN });
  assert.deepEqual(parseSchedule('every hour', now, 'UTC'), { kind: 'every', everyMs: H });
});

test('raw cron, and its next run in a timezone', () => {
  const now = MONDAY_NOON_UTC;
  assert.deepEqual(parseSchedule('0 10 * * 1-5', now, 'UTC'), { kind: 'cron', expr: '0 10 * * 1-5' });
  assert.deepEqual(parseSchedule('cron */15 * * * *', now, 'UTC'), { kind: 'cron', expr: '*/15 * * * *' });
  // 10:00 on weekdays in Kolkata is 04:30Z: Monday noon UTC → Tuesday.
  assert.equal(nextCron('0 10 * * 1-5', now, 'Asia/Kolkata'), at('2026-11-24T04:30:00Z'));
  // Friday noon UTC → Monday (skips the weekend).
  assert.equal(nextCron('0 10 * * 1-5', at('2026-11-27T12:00:00Z'), 'UTC'), at('2026-11-30T10:00:00Z'));
  // Strictly after: exactly 10:00 EST on the Saturday before DST starts → Sunday 10:00 EDT.
  assert.equal(nextCron('0 10 * * *', at('2026-03-07T15:00:00Z'), 'America/New_York'), at('2026-03-08T14:00:00Z'));
  // The 23-hour DST day must not overshoot past the first hour of the next day.
  assert.equal(nextCron('30 0 * * 1', at('2026-03-08T06:00:00Z'), 'America/New_York'), at('2026-03-09T04:30:00Z'));
  // Day names and Sunday as 7.
  assert.equal(nextCron('0 9 * * sun', now, 'UTC'), at('2026-11-29T09:00:00Z'));
  assert.equal(nextCron('0 9 * * 7', now, 'UTC'), at('2026-11-29T09:00:00Z'));
  // Day-of-month or day-of-week (standard cron): the 1st or a Wednesday.
  assert.equal(nextCron('0 9 1 * 3', now, 'UTC'), at('2026-11-25T09:00:00Z'));
});

test('bad input throws ScheduleError with a reason', () => {
  const now = MONDAY_NOON_UTC;
  for (const bad of ['', 'blah', 'every blursday', 'every', '0 25 * * *', 'cron 61 * * * *', '2026-02-30 09:00', '25:00']) {
    assert.throws(() => parseSchedule(bad, now, 'UTC'), ScheduleError, bad);
  }
  assert.throws(() => parseSchedule('3d', now, 'Mars/Olympus'), /unknown timezone/);
  assert.throws(() => parseSchedule('0 25 * * *', now, 'UTC'), /out of range/);
});

test('past times are rejected', () => {
  const now = MONDAY_NOON_UTC;
  assert.throws(() => parseSchedule('today 8am', now, 'UTC'), /in the past/);
  assert.throws(() => parseSchedule('2020-01-01 09:00', now, 'UTC'), /in the past/);
  assert.throws(() => parseSchedule('2026-11-23T11:00:00Z', now, 'UTC'), /in the past/);
});

test('nextRun, minGap, describeSchedule', () => {
  const now = MONDAY_NOON_UTC;
  assert.equal(nextRun({ kind: 'once', at: now + H }, now, 'UTC'), now + H);
  assert.equal(nextRun({ kind: 'once', at: now + H }, now + H, 'UTC'), null);
  assert.equal(nextRun({ kind: 'every', everyMs: 2 * H }, now, 'UTC'), now + 2 * H);
  assert.equal(minGap({ kind: 'every', everyMs: 2 * H }, now, 'UTC'), 2 * H);
  assert.equal(minGap({ kind: 'cron', expr: '*/5 * * * *' }, now, 'UTC'), 5 * MIN);
  assert.equal(minGap({ kind: 'cron', expr: '0 10 * * 1-5' }, now, 'UTC'), D);
  assert.equal(minGap({ kind: 'once', at: now + H }, now, 'UTC'), Infinity);
  assert.equal(describeSchedule({ kind: 'every', everyMs: 2 * H }), 'every 2h');
  assert.equal(describeSchedule({ kind: 'every', everyMs: 90 * MIN }), 'every 90m');
  assert.equal(describeSchedule({ kind: 'cron', expr: '0 10 * * 1-5' }), 'cron 0 10 * * 1-5');
});
