/**
 * Credits and quota (docs/API.md "Credits and quota"): one snapshot per provider (GitHub Actions, LLM usage, Instabox,
 * NoMac, …) with its history for the sidebar footer's status. Never a key or a raw upstream error body.
 * Swift mirror: `mac/…/Models/Credits.swift`.
 */

/** `not_connected`: no key or sign-in (a quiet state, not an error). `error`: the provider failed this time. */
export type CreditState = 'ok' | 'warn' | 'over' | 'unknown' | 'not_connected' | 'error';

export type CreditRange = '24h' | '7d';

export interface CreditPoint {
  /** Epoch ms. */
  t: number;
  used: number | null;
  balance: number | null;
}

export interface CreditSnapshot {
  id: string;
  label: string;
  /** An SF Symbol name. */
  icon: string;
  state: CreditState;
  used: number | null;
  limit: number | null;
  /** What is left, for providers that report a balance rather than a use (NoMac). */
  balance: number | null;
  /** `usd`, `minutes`, `tokens`, … */
  unit: string;
  /** Epoch ms of the quota reset, when the API gives one. */
  resetsAt: number | null;
  fetchedAt: number;
  /** True when this is the last good reading, served because the refresh failed. */
  stale: boolean;
  /** Where to connect it ("Add ANTHROPIC_ADMIN_KEY in Settings → Keys"), for `not_connected`. */
  hint: string | null;
  /** A short redacted message, for `error`. */
  error: string | null;
  history: CreditPoint[];
}

export interface CreditsResponse {
  providers: CreditSnapshot[];
  /** The worst state among the providers (`over` > `warn` > `error` > `ok`); `not_connected` and `unknown` never count. */
  worst: CreditState;
  range: CreditRange;
  fetchedAt: number;
}
