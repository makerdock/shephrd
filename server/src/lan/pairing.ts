import crypto from 'node:crypto';
import type { LanScope } from '@shephrd/shared';

/**
 * The pairing secret the Mac shows. One at a time: starting a new one replaces the old. It is 10 Crockford base32
 * characters (50 bits), single use, valid for 5 minutes, and burnt after 10 wrong guesses, on top of the per-address
 * rate limit in `RateLimiter`. Only its hash is kept in memory, compared in constant time. A code carries the scope
 * (`phone` | `full`) of the device it redeems into.
 */

/** Crockford base32: no I, L, O or U, so a code read off the screen can't be mistyped into another valid one. */
const ALPHABET = '0123456789ABCDEFGHJKMNPQRSTVWXYZ';
export const PAIRING_TTL_MS = 5 * 60_000;
export const PAIRING_MAX_FAILURES = 10;

const sha256 = (s: string) => crypto.createHash('sha256').update(s).digest();

/** What a person might type for a code: case, dashes and spaces don't matter; O→0 and I/L→1 as Crockford reads them. */
export function normalizeCode(input: string): string {
  return input
    .toUpperCase()
    .replace(/[\s-]/g, '')
    .replace(/O/g, '0')
    .replace(/[IL]/g, '1');
}

export function formatCode(code: string): string {
  return `${code.slice(0, 5)}-${code.slice(5)}`;
}

export class Pairing {
  private now: () => number;
  private open: { hash: Buffer; code: string; expiresAt: number; failures: number; scope: LanScope } | null = null;

  constructor(opts: { now?: () => number } = {}) {
    this.now = opts.now ?? Date.now;
  }

  /** A fresh code; the previous one stops working. */
  start(scope: LanScope = 'phone'): { code: string; expiresAt: number; scope: LanScope } {
    let code = '';
    const bytes = crypto.randomBytes(10);
    for (const b of bytes) code += ALPHABET[b & 31];
    const expiresAt = this.now() + PAIRING_TTL_MS;
    this.open = { hash: sha256(code), code, expiresAt, failures: 0, scope };
    return { code, expiresAt, scope };
  }

  cancel() {
    this.open = null;
  }

  /** The open code, for the Mac to show; null when none or expired. */
  current(): { code: string; expiresAt: number; scope: LanScope } | null {
    if (!this.open) return null;
    if (this.now() >= this.open.expiresAt) {
      this.open = null;
      return null;
    }
    return { code: this.open.code, expiresAt: this.open.expiresAt, scope: this.open.scope };
  }

  /** True once for the right code (it is then used up). A wrong guess counts toward burning the code. */
  redeem(input: string): boolean {
    return this.take(input) !== null;
  }

  /** `redeem`, returning the scope of the code it used up (null for a wrong or expired code). */
  take(input: string): LanScope | null {
    const open = this.open;
    if (!open || this.now() >= open.expiresAt) {
      this.open = null;
      return null;
    }
    const ok = crypto.timingSafeEqual(sha256(normalizeCode(input)), open.hash);
    if (ok) {
      this.open = null;
      return open.scope;
    }
    open.failures += 1;
    if (open.failures >= PAIRING_MAX_FAILURES) this.open = null;
    return null;
  }
}

/** A fixed-window limiter: at most `max` hits per key per `windowMs`. */
export class RateLimiter {
  private hits = new Map<string, { start: number; count: number }>();
  private max: number;
  private windowMs: number;
  private now: () => number;

  constructor(max: number, windowMs: number, now: () => number = Date.now) {
    this.max = max;
    this.windowMs = windowMs;
    this.now = now;
  }

  /** Records a hit; false when over the limit. */
  hit(key: string): boolean {
    const at = this.now();
    const h = this.hits.get(key);
    if (!h || at - h.start >= this.windowMs) {
      this.hits.set(key, { start: at, count: 1 });
      if (this.hits.size > 1000) this.prune(at);
      return true;
    }
    h.count += 1;
    return h.count <= this.max;
  }

  private prune(at: number) {
    for (const [k, h] of this.hits) if (at - h.start >= this.windowMs) this.hits.delete(k);
  }
}
