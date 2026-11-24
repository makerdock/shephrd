import { envValue } from '../secrets/env.ts';

/**
 * A call's estimated cost, and the daily spend cap (docs/API.md "Calls").
 *
 * The estimate is the call's length times one per-minute rate: no token counts come back to the server (the audio
 * flows device ↔ OpenAI directly), so duration is the only measure it has. Spend is kept in memory per local day by
 * `Calls`: a server restart resets today's total, which is acceptable for a soft cap.
 */

/**
 * Estimated USD per minute of a call: gpt-realtime-2.1 audio in and out at a typical talk/listen mix, plus input
 * transcription. A deliberately round number; the cap is a guard against a runaway day, not a bill.
 */
export const CALL_USD_PER_MIN = 0.08;

/** `SHEPHRD_CALL_DAILY_CAP_USD` when unset or not a positive number. */
export const DEFAULT_DAILY_CAP_USD = 5;

/** The day's cap in USD: `SHEPHRD_CALL_DAILY_CAP_USD` (server env, then `~/.shephrd/.env`), else $5. */
export function dailyCapUsd(env: NodeJS.ProcessEnv = process.env): number {
  const raw = envValue('SHEPHRD_CALL_DAILY_CAP_USD', env).value;
  const n = raw === null ? NaN : Number(raw);
  return Number.isFinite(n) && n > 0 ? n : DEFAULT_DAILY_CAP_USD;
}

/** A call of `ms` milliseconds, estimated. */
export const callCostUsd = (ms: number) => (Math.max(0, ms) / 60_000) * CALL_USD_PER_MIN;

/** `$0.24` (always two decimals; under a cent shows as `$0.00`). */
export const usd = (n: number) => `$${n.toFixed(2)}`;

/** The local calendar day of `t` (`2026-11-24`): the cap resets at the server's midnight. */
export function dayKey(t: number): string {
  const d = new Date(t);
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;
}
