import { NotConnectedError, type CreditProvider, type ProviderContext, type ProviderReading } from '../types.ts';
import { nextMonthStart } from './github.ts';

/**
 * LLM API spend this month, from the official admin endpoints only (never the local Claude Code / Codex logs; a
 * subscription's own limits have no public API). Anthropic: `ANTHROPIC_ADMIN_KEY` → /v1/organizations/cost_report.
 * OpenAI: `OPENAI_ADMIN_KEY` → /v1/organization/costs. Budget: optional `SHEPHRD_LLM_BUDGET_USD` (unset: no limit).
 */
const HINT = 'Add ANTHROPIC_ADMIN_KEY and/or OPENAI_ADMIN_KEY (Settings → Keys) to see API spend';

/** Anthropic cost_report: `data[].results[].amount` is a decimal string in cents (USD). */
export function parseAnthropicCost(json: unknown): number {
  const data = (json as { data?: { results?: { amount?: unknown }[] }[] } | null)?.data;
  if (!Array.isArray(data)) throw new Error('Anthropic returned no cost data');
  let cents = 0;
  for (const b of data) for (const r of b.results ?? []) cents += Number(r.amount) || 0;
  return cents / 100;
}

/** OpenAI costs: `data[].results[].amount.value` in USD. */
export function parseOpenAiCost(json: unknown): number {
  const data = (json as { data?: { results?: { amount?: { value?: unknown } }[] }[] } | null)?.data;
  if (!Array.isArray(data)) throw new Error('OpenAI returned no cost data');
  let usd = 0;
  for (const b of data) for (const r of b.results ?? []) usd += Number(r.amount?.value) || 0;
  return usd;
}

export function parseBudget(raw: string | null): number | null {
  const n = raw == null ? NaN : Number(raw);
  return Number.isFinite(n) && n > 0 ? n : null;
}

const monthStart = (now: number) => {
  const d = new Date(now);
  return Date.UTC(d.getUTCFullYear(), d.getUTCMonth(), 1);
};

async function getJson(ctx: ProviderContext, url: string, headers: Record<string, string>): Promise<unknown> {
  const res = await ctx.fetch(url, { headers, signal: AbortSignal.timeout(7_000) });
  // Only the status: the body is never read into an error, since it can echo request details.
  if (!res.ok) throw new Error(`${new URL(url).hostname} answered ${res.status}`);
  return res.json();
}

export const llm: CreditProvider = {
  id: 'llm',
  label: 'LLM API spend',
  icon: 'brain',
  ttlMs: 5 * 60_000,
  async fetch(ctx): Promise<ProviderReading> {
    const anthropic = ctx.secret('ANTHROPIC_ADMIN_KEY');
    const openai = ctx.secret('OPENAI_ADMIN_KEY');
    if (!anthropic && !openai) throw new NotConnectedError(HINT);
    const start = monthStart(ctx.now());
    const parts = await Promise.all([
      anthropic &&
        getJson(ctx, `https://api.anthropic.com/v1/organizations/cost_report?starting_at=${new Date(start).toISOString()}&bucket_width=1d&limit=31`, { 'x-api-key': anthropic, 'anthropic-version': '2023-06-01' }).then(parseAnthropicCost),
      openai && getJson(ctx, `https://api.openai.com/v1/organization/costs?start_time=${Math.floor(start / 1000)}&bucket_width=1d&limit=31`, { authorization: `Bearer ${openai}` }).then(parseOpenAiCost),
    ]);
    const used = parts.reduce<number>((a, b) => a + (b || 0), 0);
    const limit = parseBudget(ctx.secret('SHEPHRD_LLM_BUDGET_USD'));
    return { used, limit, balance: limit == null ? null : Math.max(0, limit - used), unit: 'usd', resetsAt: nextMonthStart(ctx.now()) };
  },
};
