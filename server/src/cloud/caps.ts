/**
 * Cost controls for cloud Sessions: environment variables, which Settings → Instabox (`prefs.ts`) overrides. Pure, unit-tested.
 *
 * - `SHEPHRD_CLOUD_MAX` (default 4): boxes Shephrd has alive at once (running or paused; a paused box still holds a
 *   Session). Counted from the provider's own list by the `shephrd` label, so a box the server forgot about
 *   after a restart still counts.
 * - `SHEPHRD_CLOUD_DAILY_USD` (default 5): today's spend on the provider account (UTC day, as `instabox usage`
 *   reports it). At or over the cap no new cloud Session starts; running ones carry on. At 80% the spawn still works but
 *   says so.
 */

export interface CloudCaps {
  maxBoxes: number;
  dailyUsd: number;
}

const num = (v: string | undefined, fallback: number) => {
  const n = Number(v);
  return v !== undefined && v !== '' && Number.isFinite(n) && n >= 0 ? n : fallback;
};

/** `saved` (Settings → Instabox) wins over the environment: a number the user set in the app is the one that applies. */
export function readCaps(env: NodeJS.ProcessEnv = process.env, saved: { maxBoxes?: number | null; dailyUsd?: number | null } = {}): CloudCaps {
  return { maxBoxes: saved.maxBoxes ?? Math.floor(num(env.SHEPHRD_CLOUD_MAX, 4)), dailyUsd: saved.dailyUsd ?? num(env.SHEPHRD_CLOUD_DAILY_USD, 5) };
}

export type CapDecision = { ok: true; warning: string | null } | { ok: false; reason: string };

/**
 * May one more box start? `alive` = Shephrd's boxes that exist now; `spentToday` = USD so far today, or null when the
 * provider couldn't say. Unknown spend refuses: a cap that can't be checked isn't enforced.
 */
export function checkCaps(caps: CloudCaps, alive: number, spentToday: number | null): CapDecision {
  if (alive >= caps.maxBoxes) {
    return { ok: false, reason: `${alive} cloud box${alive === 1 ? ' is' : 'es are'} already running (SHEPHRD_CLOUD_MAX=${caps.maxBoxes}, or Settings → Instabox). Close a cloud Session or run this one locally.` };
  }
  if (spentToday === null) return { ok: false, reason: "Couldn't read today's cloud spend, so the daily cap can't be checked. Run it locally, or try again." };
  if (spentToday >= caps.dailyUsd) {
    return { ok: false, reason: `Today's cloud spend is $${spentToday.toFixed(2)}, at the $${caps.dailyUsd.toFixed(2)} daily cap (SHEPHRD_CLOUD_DAILY_USD, or Settings → Instabox). Run it locally, or raise the cap.` };
  }
  const warning = spentToday >= caps.dailyUsd * 0.8 ? `Cloud spend today is $${spentToday.toFixed(2)} of the $${caps.dailyUsd.toFixed(2)} daily cap.` : null;
  return { ok: true, warning };
}

/**
 * Serializes cap checks, so two spawns at once can't both see 3 of 4 boxes and make 5 (`lifecycle.ts` `reserve` also counts
 * the creates that are still under way).
 * `run(fn)` holds the slot until `fn` settles.
 */
export class CapGate {
  private tail: Promise<unknown> = Promise.resolve();

  run<T>(fn: () => Promise<T>): Promise<T> {
    const next = this.tail.then(fn, fn);
    this.tail = next.catch(() => {});
    return next;
  }
}
