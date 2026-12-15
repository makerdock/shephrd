import type { CreditState } from '@shephrd/shared';
import type { ProviderReading } from './types.ts';

export const WARN_AT = 0.8;

/** warn at ≥80% of the limit, over above 100%. Without a limit, a balance under `warnBelow` / `overBelow`. */
export function stateOf(r: ProviderReading): CreditState {
  if (r.limit != null && r.limit > 0 && r.used != null) {
    const f = r.used / r.limit;
    return f > 1 ? 'over' : f >= WARN_AT ? 'warn' : 'ok';
  }
  if (r.balance != null && (r.overBelow != null || r.warnBelow != null)) {
    if (r.overBelow != null && r.balance < r.overBelow) return 'over';
    if (r.warnBelow != null && r.balance < r.warnBelow) return 'warn';
    return 'ok';
  }
  return r.used != null || r.balance != null ? 'ok' : 'unknown';
}

const RANK: Record<CreditState, number> = { over: 4, warn: 3, error: 2, ok: 1, unknown: 0, not_connected: 0 };

/** The worst state wins; `not_connected` and `unknown` never count. */
export function worstOf(states: CreditState[]): CreditState {
  return states.reduce<CreditState>((w, s) => (RANK[s] > RANK[w] ? s : w), 'ok');
}
