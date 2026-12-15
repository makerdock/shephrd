import { NotConnectedError, type CreditProvider, type ProviderReading } from '../types.ts';

const HINT = 'Sign in to GitHub on the server (gh auth login) with the "user" scope';

/** `gh api /users/{login}/settings/billing/actions`: `{total_minutes_used, included_minutes, …}`. Null when it has neither. */
export function parseActions(json: unknown): ProviderReading | null {
  const j = json as { total_minutes_used?: unknown; included_minutes?: unknown } | null;
  if (!j || typeof j.total_minutes_used !== 'number') return null;
  const included = typeof j.included_minutes === 'number' && j.included_minutes > 0 ? j.included_minutes : null;
  return { used: j.total_minutes_used, limit: included, balance: included == null ? null : Math.max(0, included - j.total_minutes_used), unit: 'minutes', resetsAt: null };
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
    if (who.code !== 0) throw new NotConnectedError(HINT);
    const login = (JSON.parse(who.stdout) as { login?: unknown }).login;
    if (typeof login !== 'string' || !/^[A-Za-z0-9-]+$/.test(login)) throw new NotConnectedError(HINT);
    const r = await ctx.gh(['api', `/users/${login}/settings/billing/actions`]);
    // 403 / 404: the token lacks the billing scope, or the account has no such endpoint.
    if (r.code !== 0) throw new NotConnectedError(HINT);
    const reading = parseActions(JSON.parse(r.stdout));
    if (!reading) throw new Error('GitHub returned no Actions usage');
    return { ...reading, resetsAt: nextMonthStart(ctx.now()) };
  },
};
