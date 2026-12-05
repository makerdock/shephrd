import type { Box } from './provider.ts';

/**
 * Spend estimates for the Machines page and the "80% of the daily cap" card. Instabox reports cost per account, not per
 * box, so everything per box is an estimate: a running box's hours today × a per-hour rate. Pure, unit-tested with a fake clock.
 *
 * - `BOX_HOURLY_USD` (default 0.05, `SHEPHRD_CLOUD_BOX_HOURLY_USD`): not a published rate. Shephrd's usual box is 2 vCPU /
 *   4 GiB; set the number from your plan if you know it. It is only ever shown as "estimated".
 * - A paused or stopped box is counted as 0 (it isn't billed for compute), and a box whose creation time the provider
 *   didn't give has no estimate rather than a guessed one. A box that paused for part of the day reads high.
 */

export const DEFAULT_BOX_HOURLY_USD = 0.05;

export function boxHourlyUsd(env: NodeJS.ProcessEnv = process.env): number {
  const n = Number(env.SHEPHRD_CLOUD_BOX_HOURLY_USD);
  return env.SHEPHRD_CLOUD_BOX_HOURLY_USD && Number.isFinite(n) && n >= 0 ? n : DEFAULT_BOX_HOURLY_USD;
}

/** 00:00 UTC of `now`'s day, epoch ms. */
export const utcDayStart = (now: number) => Math.floor(now / 86_400_000) * 86_400_000;

/** USD this box has probably cost since 00:00 UTC, or null when it can't be estimated. */
export function boxSpentTodayUsd(box: Pick<Box, 'state' | 'createdAt'>, now: number, perHour = boxHourlyUsd()): number | null {
  if (box.state === 'paused' || box.state === 'stopped' || box.state === 'gone') return 0;
  if (box.createdAt == null || box.createdAt > now) return null;
  const hours = (now - Math.max(box.createdAt, utcDayStart(now))) / 3_600_000;
  return Math.round(hours * perHour * 100) / 100;
}

/** Sum of the boxes' estimates; null when any box couldn't be estimated (no confident total from a partial sum). */
export function shephrdBoxesTodayUsd(boxes: Pick<Box, 'state' | 'createdAt'>[], now: number, perHour = boxHourlyUsd()): number | null {
  let total = 0;
  for (const b of boxes) {
    const v = boxSpentTodayUsd(b, now, perHour);
    if (v == null) return null;
    total += v;
  }
  return boxes.length ? Math.round(total * 100) / 100 : null;
}

export const SPEND_CARD_ID = 'system:cloud-spend';
export const SPEND_CARD_AT = 0.8;

export interface SpendCard {
  id: string;
  title: string;
  summary: string;
  headline: string;
  /** The UTC day: dismissing the card keeps it away until the next day. */
  fingerprint: string;
}

/**
 * The last account spend reading and the cap it was read against. `card(now)` is the system card for it: raised from 80%
 * of the daily cap, once per UTC day (a dismissal sticks to the day via the fingerprint; a reading from yesterday
 * raises nothing).
 */
export class SpendWatch {
  private last: { spent: number; cap: number; at: number } | null = null;

  note(spentUsd: number | null, capUsd: number, now: number) {
    if (spentUsd == null || !(capUsd > 0)) return;
    this.last = { spent: spentUsd, cap: capUsd, at: now };
  }

  card(now: number): SpendCard | null {
    const l = this.last;
    if (!l || utcDayStart(l.at) !== utcDayStart(now) || l.spent < l.cap * SPEND_CARD_AT) return null;
    const pct = Math.round((l.spent / l.cap) * 100);
    const over = l.spent >= l.cap;
    const money = `about $${l.spent.toFixed(2)} of the $${l.cap.toFixed(2)} daily cap`;
    return {
      id: SPEND_CARD_ID,
      title: over ? 'Cloud spend is at the daily cap' : `Cloud spend is at ${pct}% of the daily cap`,
      summary: `Today's Instabox spend on the whole account is ${money} (estimated, UTC day). ${over ? 'No new cloud Session or Worker starts until tomorrow or the cap is raised' : 'At the cap no new cloud Session or Worker starts'}; running ones carry on. Raise the cap in Settings → Instabox, or stop boxes you don't need on the Machines page.`,
      headline: over ? `Cloud spend hit the daily cap (${money}).` : `Cloud spend is ${money}.`,
      fingerprint: new Date(utcDayStart(now)).toISOString().slice(0, 10),
    };
  }
}

/** The server's one watch: the cloud reads feed it, the load guard shows its card. */
export const spendWatch = new SpendWatch();
