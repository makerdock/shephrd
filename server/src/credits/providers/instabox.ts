import { linuxCost } from '../../cloud/instabox.ts';
import type { CreditProvider } from '../types.ts';

/** `instabox usage --json`: the billing period's cost (leased Macs left out, as in `SpendTracker`). No limit is known. */
export const instabox: CreditProvider = {
  id: 'instabox',
  label: 'Instabox sandboxes',
  icon: 'shippingbox',
  async fetch(ctx) {
    const u = (await ctx.instabox(['usage'])) as { cost?: { costUSD?: unknown; macosUSD?: unknown } } | null;
    const used = linuxCost(u?.cost);
    if (used == null) throw new Error('Instabox reported no cost');
    return { used, limit: null, balance: null, unit: 'usd', resetsAt: null };
  },
};
