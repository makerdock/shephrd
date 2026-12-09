import { randomBytes, timingSafeEqual } from 'node:crypto';
import type { TakeoverWriter } from '@shephrd/shared';

/** A writer that sent nothing for this long, and has no stream open, loses the lease. */
export const IDLE_MS = 10 * 60_000;
/** A writer whose stream dropped keeps the lease this long (a reconnect), then loses it. */
export const GRACE_MS = 15_000;

export class LeaseError extends Error {
  status: number;
  holder?: TakeoverWriter;
  constructor(status: number, message: string, holder?: TakeoverWriter) {
    super(message);
    this.status = status;
    this.holder = holder;
  }
}

/**
 * Who may type into one pane: at most one holder, proven by a random lease secret that comes with every input. Viewers
 * need no lease. Pure state: the caller supplies the time and `streaming` (whether the holder still has a stream open).
 */
export class Lease {
  private holder: string | null = null;
  private secret = '';
  private since = 0;
  private lastInput = 0;
  private lostStreamAt: number | null = null;

  writer(): TakeoverWriter {
    return { holder: this.holder, since: this.holder ? this.since : null };
  }

  /** Take the lease. A held one is refused (409, naming the holder) unless `force`; the same client asking again gets a new secret. */
  claim(clientId: string, force: boolean, now: number): { lease: string; reason: 'taken' | 'forced' } {
    if (!clientId || clientId.length > 80) throw new LeaseError(400, 'clientId must be 1–80 characters');
    let reason: 'taken' | 'forced' = 'taken';
    if (this.holder && this.holder !== clientId) {
      if (!force) throw new LeaseError(409, 'another window is in control of this terminal', this.writer());
      reason = 'forced';
    }
    this.holder = clientId;
    this.secret = randomBytes(24).toString('base64url');
    this.since = now;
    this.lastInput = now;
    this.lostStreamAt = null;
    return { lease: this.secret, reason };
  }

  /** The holder's lease check for one input; counts as activity. */
  check(lease: unknown, now: number) {
    if (!this.holder) throw new LeaseError(409, 'nobody is in control: take over first');
    const a = Buffer.from(typeof lease === 'string' ? lease : '');
    const b = Buffer.from(this.secret);
    if (a.length !== b.length || !timingSafeEqual(a, b)) throw new LeaseError(403, 'you are not in control of this terminal');
    this.lastInput = now;
  }

  /** Release; false when `lease` isn't the holder's (nothing changes). */
  release(lease: unknown): boolean {
    const a = Buffer.from(typeof lease === 'string' ? lease : '');
    const b = Buffer.from(this.secret);
    if (!this.holder || a.length !== b.length || !timingSafeEqual(a, b)) return false;
    this.holder = null;
    this.secret = '';
    return true;
  }

  /** Whether the holder has a stream open; called on every change and tick. Returns true when the lease just lapsed. */
  tick(streaming: boolean, now: number): boolean {
    if (!this.holder) return false;
    if (streaming) this.lostStreamAt = null;
    else this.lostStreamAt ??= now;
    const gone = (this.lostStreamAt != null && now - this.lostStreamAt >= GRACE_MS) || now - this.lastInput >= IDLE_MS;
    if (!gone) return false;
    this.holder = null;
    this.secret = '';
    return true;
  }
}
