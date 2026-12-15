import type { CreditRange, CreditSnapshot, CreditsResponse } from '@shephrd/shared';
import { redactStored } from '../redact.ts';
import { stateOf, worstOf } from './state.ts';
import { NotConnectedError, type CreditProvider, type CreditStore, type ProviderContext, type ProviderReading } from './types.ts';

const DEFAULT_TTL_MS = 60_000;
const DEFAULT_TIMEOUT_MS = 8_000;
export const RANGE_MS: Record<CreditRange, number> = { '24h': 86_400_000, '7d': 7 * 86_400_000 };
const MAX_POINTS = 200;
/** `?refresh=1` skips the cache at most this often. */
export const REFRESH_MIN_MS = 15_000;

type Base = Omit<CreditSnapshot, 'history'>;
interface Entry {
  at: number;
  good: Base | null;
  base: Base;
  inflight: Promise<void> | null;
}

export class CreditsService {
  private readonly entries = new Map<string, Entry>();
  private lastForced = 0;

  private readonly providers: () => CreditProvider[];
  private readonly ctx: ProviderContext;
  private readonly store: CreditStore;

  constructor(providers: () => CreditProvider[], ctx: ProviderContext, store: CreditStore) {
    this.providers = providers;
    this.ctx = ctx;
    this.store = store;
  }

  async snapshot(range: CreditRange, refresh = false): Promise<CreditsResponse> {
    const now = this.ctx.now();
    const force = refresh && now - this.lastForced >= REFRESH_MIN_MS;
    if (force) this.lastForced = now;
    const list = this.providers();
    // Each provider settles on its own, so one slow or failing one never holds back or fails the rest.
    await Promise.allSettled(list.map((p) => this.refresh(p, force)));
    const from = now - RANGE_MS[range];
    const providers = list.map((p): CreditSnapshot => {
      const e = this.entries.get(p.id)!;
      return { ...e.base, history: this.store.history(p.id, from, MAX_POINTS) };
    });
    return { providers, worst: worstOf(providers.map((p) => p.state)), range, fetchedAt: now };
  }

  private refresh(p: CreditProvider, force: boolean): Promise<void> {
    const now = this.ctx.now();
    const e = this.entries.get(p.id);
    if (e?.inflight) return e.inflight;
    if (e && !force && now - e.at < (p.ttlMs ?? DEFAULT_TTL_MS)) return Promise.resolve();
    const entry: Entry = e ?? { at: 0, good: null, base: this.empty(p, now), inflight: null };
    this.entries.set(p.id, entry);
    entry.inflight = this.read(p, entry).finally(() => {
      entry.inflight = null;
    });
    return entry.inflight;
  }

  private empty(p: CreditProvider, now: number): Base {
    return { id: p.id, label: p.label, icon: p.icon, state: 'unknown', used: null, limit: null, balance: null, unit: '', resetsAt: null, fetchedAt: now, stale: false, hint: null, error: null };
  }

  private async read(p: CreditProvider, entry: Entry): Promise<void> {
    const now = this.ctx.now();
    entry.at = now;
    let timer: ReturnType<typeof setTimeout> | undefined;
    try {
      const out = await Promise.race([
        p.fetch(this.ctx),
        new Promise<never>((_, rej) => void (timer = setTimeout(() => rej(new Error('timed out')), p.timeoutMs ?? DEFAULT_TIMEOUT_MS))),
      ]);
      if ('notConnected' in out) {
        entry.good = null;
        entry.base = { ...this.empty(p, now), state: 'not_connected', hint: out.notConnected };
        return;
      }
      const r: ProviderReading = out;
      const good: Base = { ...this.empty(p, now), state: stateOf(r), used: r.used, limit: r.limit, balance: r.balance, unit: r.unit, resetsAt: r.resetsAt };
      entry.good = good;
      entry.base = good;
      this.store.record(p.id, now, r.used, r.balance);
    } catch (err) {
      if (err instanceof NotConnectedError) {
        entry.good = null;
        entry.base = { ...this.empty(p, now), state: 'not_connected', hint: err.message };
        return;
      }
      // The message is cut and redacted: an upstream error body is never passed on as it is.
      const msg = redactStored(err instanceof Error ? err.message : 'failed').replace(/\s+/g, ' ').slice(0, 160);
      entry.base = entry.good ? { ...entry.good, stale: true, error: msg } : { ...this.empty(p, now), state: 'error', error: msg };
    } finally {
      clearTimeout(timer);
    }
  }
}
