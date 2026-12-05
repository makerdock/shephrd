/**
 * A sliding-window limiter, in memory: `max` events per `windowMs` per key. `retryAfter(key)` is how many seconds until
 * the next one would be allowed (0 = now); `hit(key)` records one. The password gate records only failures, the comment
 * endpoint every comment. Restarting the server forgets it, which is fine for a guess limit this small.
 */
export class RateLimiter {
  private readonly hits = new Map<string, number[]>();
  readonly max: number;
  readonly windowMs: number;
  private readonly now: () => number;

  constructor(max: number, windowMs: number, now: () => number = Date.now) {
    this.max = max;
    this.windowMs = windowMs;
    this.now = now;
  }

  private live(key: string): number[] {
    const t = this.now() - this.windowMs;
    const list = (this.hits.get(key) ?? []).filter((at) => at > t);
    if (list.length) this.hits.set(key, list);
    else this.hits.delete(key);
    return list;
  }

  retryAfter(key: string): number {
    const list = this.live(key);
    if (list.length < this.max) return 0;
    return Math.max(1, Math.ceil((list[list.length - this.max]! + this.windowMs - this.now()) / 1000));
  }

  hit(key: string): void {
    const list = this.live(key);
    list.push(this.now());
    this.hits.set(key, list);
    if (this.hits.size > 10_000) for (const k of [...this.hits.keys()].slice(0, 5_000)) this.live(k);
  }
}
