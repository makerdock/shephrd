import type { CreditPoint } from '@shephrd/shared';
import type { CreditStore, ProviderContext } from './types.ts';

/** Test doubles: no live calls anywhere. */
export class MemoryStore implements CreditStore {
  rows = new Map<string, CreditPoint[]>();
  record(p: string, t: number, used: number | null, balance: number | null) {
    this.rows.set(p, [...(this.rows.get(p) ?? []), { t, used, balance }]);
  }
  history(p: string, since: number) {
    return (this.rows.get(p) ?? []).filter((r) => r.t >= since);
  }
}

export function fakeContext(over: Partial<ProviderContext> = {}, clock = { t: 1_800_000_000_000 }): ProviderContext & { clock: { t: number } } {
  return {
    gh: async () => ({ code: 1, stdout: '', stderr: '' }),
    nomac: async () => ({ code: 0, stdout: '', stderr: '' }),
    instabox: async () => ({}),
    secret: () => null,
    fetch: (async () => new Response('{}', { status: 500 })) as typeof fetch,
    now: () => clock.t,
    ...over,
    clock,
  };
}
