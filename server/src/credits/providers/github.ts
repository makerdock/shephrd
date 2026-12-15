import type { GhResult } from '../../github/gh.ts';
import { NotConnectedError, type CreditProvider, type ProviderReading } from '../types.ts';

const HINT = 'Sign in to GitHub on the server with the "user" scope: gh auth login, then gh auth refresh -h github.com -s user';

/**
 * `gh api /users/{login}/settings/billing/usage?year=&month=`: `{usageItems: [{product: 'Actions', unitType: 'minutes',
 * quantity, …}]}`, summed over the Actions minutes (storage and the other products left out; names match in any case).
 * The report carries no included-minutes figure, so there is no limit. Null when the answer is no usage report.
 * (GitHub retired the older `/settings/billing/actions`, which had one.)
 */
export function parseActions(json: unknown): ProviderReading | null {
  const items = (json as { usageItems?: { product?: unknown; unitType?: unknown; quantity?: unknown }[] } | null)?.usageItems;
  if (!Array.isArray(items)) return null;
  let used = 0;
  for (const i of items) {
    if (String(i?.product).toLowerCase() === 'actions' && String(i?.unitType).toLowerCase() === 'minutes') used += Number(i.quantity) || 0;
  }
  return { used, limit: null, balance: null, unit: 'minutes', resetsAt: null };
}

/**
 * A failed `gh` call: not connected only when `gh` is missing, signed out (exit 4) or refused for its scope (401, 403,
 * 404). A rate limit, a timeout or GitHub being down is a plain failure, so the last good reading stays.
 */
export function ghFailure(r: GhResult): Error {
  const status = Number(/HTTP (\d{3})/.exec(r.stderr)?.[1] ?? 0);
  if (/rate limit/i.test(r.stderr)) return new Error('GitHub rate limit reached');
  if (r.code === 4 || /ENOENT/.test(r.stderr) || [401, 403, 404].includes(status)) return new NotConnectedError(HINT);
  return new Error(status ? `GitHub answered ${status}` : 'GitHub did not answer');
}

/** The first of next month (UTC): the billing cycle of a personal plan. */
export const nextMonthStart = (now: number) => {
  const d = new Date(now);
  return Date.UTC(d.getUTCFullYear(), d.getUTCMonth() + 1, 1);
};

export const github: CreditProvider = {
  id: 'github-actions',
  label: 'GitHub Actions',
  icon: 'chevron.left.forwardslash.chevron.right',
  ttlMs: 5 * 60_000,
  async fetch(ctx) {
    const who = await ctx.gh(['api', 'user']);
    if (who.code !== 0) throw ghFailure(who);
    const login = (JSON.parse(who.stdout) as { login?: unknown }).login;
    if (typeof login !== 'string' || !/^[A-Za-z0-9-]+$/.test(login)) throw new NotConnectedError(HINT);
    const now = new Date(ctx.now());
    const r = await ctx.gh(['api', `/users/${login}/settings/billing/usage?year=${now.getUTCFullYear()}&month=${now.getUTCMonth() + 1}`]);
    // 403 / 404: the token lacks the billing scope, or the account has no such endpoint.
    if (r.code !== 0) throw ghFailure(r);
    const reading = parseActions(JSON.parse(r.stdout));
    if (!reading) throw new Error('GitHub returned no Actions usage');
    return { ...reading, resetsAt: nextMonthStart(ctx.now()) };
  },
};
