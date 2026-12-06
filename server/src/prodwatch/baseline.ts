import type { Anomaly } from '@shephrd/shared';

/**
 * Prod watch's maths and rules, kept pure so they test without a database or a clock (docs/plans/prod-watch.md §3):
 * a rolling 7-day hourly baseline per source, the ≥ 3× spike test, the 24 h baseline-learning window after connecting,
 * the 24 h cooldown per carded fingerprint, and when a carded anomaly may reopen (a regression).
 */

export const HOUR_MS = 3_600_000;
export const DAY_MS = 24 * HOUR_MS;
export const BASELINE_DAYS = 7;
/** How long a new connection only learns. */
export const LEARNING_MS = DAY_MS;
/** A carded anomaly can't card again before this long has passed. */
export const COOLDOWN_MS = DAY_MS;
export const SPIKE_FACTOR = 3;
/** Absolute floor: errors in the hour below this are never a spike, however quiet the baseline was. */
export const SPIKE_FLOOR = 10;
/** Minimum errors seen in the scan that triggers it, so one old batch can't read as a burst. */
export const SPIKE_MIN_SAMPLE = 5;
const MAX_SEEN = 200;

/** What a source remembers between scans (`data_sources.baseline`). Counts and fingerprint hashes only, no log text. */
export interface SourceBaseline {
  /** When the first scan ran: the start of the learning window. */
  learningSince: number;
  /** Error count per epoch hour, the last 7 days. */
  hours: Record<string, number>;
  /** Fingerprints already seen (learned or carded), newest last: a new group is one not in here. */
  seen: string[];
  /** The rate a fingerprint had when it was carded, for the regression test. */
  carded: Record<string, number>;
}

export const emptyBaseline = (now: number): SourceBaseline => ({ learningSince: now, hours: {}, seen: [], carded: {} });

/** The saved baseline, or a fresh one when there is none or it is not ours. */
export function readBaseline(raw: unknown, now: number): SourceBaseline {
  const b = raw as Partial<SourceBaseline> | null;
  if (!b || typeof b !== 'object' || typeof b.learningSince !== 'number') return emptyBaseline(now);
  return {
    learningSince: b.learningSince,
    hours: b.hours && typeof b.hours === 'object' ? { ...b.hours } : {},
    seen: Array.isArray(b.seen) ? b.seen.filter((s) => typeof s === 'string') : [],
    carded: b.carded && typeof b.carded === 'object' ? { ...b.carded } : {},
  };
}

const hourOf = (at: number) => Math.floor(at / HOUR_MS);

/** Adds `count` errors at `at` to the hourly buckets and drops what fell out of the 7-day window. Mutates `b`. */
export function addSamples(b: SourceBaseline, at: number, count: number) {
  if (count > 0) b.hours[hourOf(at)] = (b.hours[hourOf(at)] ?? 0) + count;
  const oldest = hourOf(at) - BASELINE_DAYS * 24;
  for (const k of Object.keys(b.hours)) if (Number(k) < oldest) delete b.hours[k];
}

/** Errors in the hour containing `at`. */
export const currentHourCount = (b: SourceBaseline, at: number): number => b.hours[hourOf(at)] ?? 0;

/**
 * Mean errors per hour over the completed hours of the window (the current, partial hour excluded). A source scanned
 * for 3 hours divides by 3, not 168, so a young baseline is not near zero by construction. Hours with no entry count 0.
 */
export function baselineRate(b: SourceBaseline, now: number): number {
  const nowHour = hourOf(now);
  const first = Math.max(hourOf(b.learningSince), nowHour - BASELINE_DAYS * 24);
  const span = Math.max(1, nowHour - first);
  let sum = 0;
  for (let h = first; h < nowHour; h++) sum += b.hours[h] ?? 0;
  return sum / span;
}

export const isLearning = (b: SourceBaseline, now: number): boolean => now - b.learningSince < LEARNING_MS;

/**
 * Spike: this hour's count is at least 3× the 7-day hourly baseline, above the absolute floor, with a minimum sample in
 * this scan. `baseline` of 0 leaves the floor to decide.
 */
export function isSpike(opts: { hourCount: number; baseline: number; scanSample: number }): boolean {
  const { hourCount, baseline, scanSample } = opts;
  return scanSample >= SPIKE_MIN_SAMPLE && hourCount >= SPIKE_FLOOR && hourCount >= SPIKE_FACTOR * baseline;
}

/** Remembers a fingerprint as seen (bounded). Mutates `b`. */
export function markSeen(b: SourceBaseline, fp: string) {
  const i = b.seen.indexOf(fp);
  if (i >= 0) b.seen.splice(i, 1);
  b.seen.push(fp);
  if (b.seen.length > MAX_SEEN) b.seen.splice(0, b.seen.length - MAX_SEEN);
}

/**
 * What a signal does to an anomaly that already exists:
 * - `card`: it has never been carded (it overflowed the day's budget), so try to card it now;
 * - `bump`: the same problem, still inside its cooldown or not regressed: only the counters move;
 * - `reopen`: a regression: past the cooldown and either resolved-then-back or at ≥ 3× the carded rate.
 * Muted anomalies never reopen.
 */
export type Repeat = 'card' | 'bump' | 'reopen';

export function repeatOf(a: Pick<Anomaly, 'state' | 'cooldownUntil'>, now: number, count: number, cardedRate: number | undefined): Repeat {
  if (a.state === 'muted') return 'bump';
  if (a.cooldownUntil === null) return a.state === 'open' ? 'card' : 'bump';
  if (now < a.cooldownUntil) return 'bump';
  if (a.state === 'resolved') return 'reopen';
  if (cardedRate !== undefined && cardedRate > 0 && count >= SPIKE_FACTOR * cardedRate) return 'reopen';
  return 'bump';
}

/** Start of the server's local day containing `at` (the budget's day). */
export function startOfDay(at: number): number {
  const d = new Date(at);
  return new Date(d.getFullYear(), d.getMonth(), d.getDate()).getTime();
}

/** Anomalies carded today in a Workspace: a card slot is spent when `cooldownUntil` was set, i.e. `cooldownUntil - 24 h` is today. */
export function cardedToday(anomalies: readonly Pick<Anomaly, 'workspaceId' | 'cooldownUntil'>[], workspaceId: string, now: number): number {
  const from = startOfDay(now);
  return anomalies.filter((a) => a.workspaceId === workspaceId && a.cooldownUntil !== null && a.cooldownUntil - COOLDOWN_MS >= from).length;
}
