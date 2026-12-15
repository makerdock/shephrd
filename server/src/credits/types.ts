import type { CreditPoint } from '@shephrd/shared';
import type { GhRunner } from '../github/gh.ts';
import type { NomacRunner } from '../cloud/nomac.ts';

/** What one provider read this time. A balance-only provider (NoMac) sets `warnBelow` / `overBelow` instead of a limit. */
export interface ProviderReading {
  used: number | null;
  limit: number | null;
  balance: number | null;
  /** `usd`, `minutes`, `tokens`, … */
  unit: string;
  resetsAt: number | null;
  /** With no `limit`: warn / over when the balance falls under these. */
  warnBelow?: number;
  overBelow?: number;
}

/** No key or sign-in: a quiet state with a hint, not an error. */
export interface NotConnected {
  notConnected: string;
}

/** What a provider may reach, all injectable so tests never call a live API. */
export interface ProviderContext {
  gh: GhRunner;
  nomac: NomacRunner;
  /** `instabox <args> --json`, parsed; rejects when the CLI is missing or signed out. */
  instabox: (args: string[]) => Promise<unknown>;
  /** An API key by env name (process env, then the env file); null when unset. Never leaves the server. */
  secret: (name: string) => string | null;
  fetch: typeof fetch;
  now: () => number;
}

/** One entry of the registry. Adding a provider = one file in `providers/` + one line in `registry.ts`. */
export interface CreditProvider {
  id: string;
  label: string;
  /** An SF Symbol name. */
  icon: string;
  /** How long a reading is reused, so polling clients can't hammer the upstream (default 60 s). */
  ttlMs?: number;
  /** Give up on this provider after this long (default 8 s). */
  timeoutMs?: number;
  fetch(ctx: ProviderContext): Promise<ProviderReading | NotConnected>;
}

export interface CreditStore {
  record(provider: string, t: number, used: number | null, balance: number | null): void;
  history(provider: string, since: number, max: number): CreditPoint[];
}

/** Thrown by a provider (or its context) when the key or sign-in is missing: `message` is the hint shown to the user. */
export class NotConnectedError extends Error {}
