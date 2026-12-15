import { LOW_CREDIT_USD, NO_BOXES_CREDIT_USD, parseCredit } from '../../cloud/nomac.ts';
import { NotConnectedError, type CreditProvider } from '../types.ts';

/** `nomac whoami` (the Machines page's reading): a balance with no limit, warn under $3, over under $1 (no Mac for boxes). */
export const nomac: CreditProvider = {
  id: 'nomac',
  label: 'NoMac credit',
  icon: 'laptopcomputer',
  async fetch(ctx) {
    const r = await ctx.nomac(['whoami']).catch((e: NodeJS.ErrnoException) => {
      if (e?.code === 'ENOENT') throw new NotConnectedError('Install NoMac: Settings → Setup');
      throw e;
    });
    if (r.code !== 0) throw new NotConnectedError('Sign in to NoMac: run nomac login on the server');
    const credit = parseCredit(r.stdout);
    if (credit == null) throw new Error('NoMac printed no credit');
    return { used: null, limit: null, balance: credit, unit: 'usd', resetsAt: null, warnBelow: LOW_CREDIT_USD, overBelow: NO_BOXES_CREDIT_USD };
  },
};
