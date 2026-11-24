import { readPane } from './client.ts';
import { stats } from '../transcripts/stats.ts';

/**
 * Screen reads (`pane.read`) for agents shown from their screen, cached per pane. A read is reused while herdr's view
 * of the pane hasn't changed (`signal`: its revision, the agent's state sequence, status and title) and is younger than
 * `maxAgeMs`: output can change without the signal moving, so the cache never trusts it for long. Reads of one pane are
 * at least `minGapMs` apart whatever the signal says, and a read already in flight is joined, not repeated.
 */
export interface ScreenCacheOptions {
  maxAgeMs?: number;
  minGapMs?: number;
  read?: (paneId: string, lines: number) => Promise<string>;
  now?: () => number;
}

export class ScreenCache {
  private entries = new Map<string, { text: string; lines: number; signal: string; at: number }>();
  private inflight = new Map<string, Promise<string>>();
  private readonly maxAgeMs: number;
  private readonly minGapMs: number;
  private readonly read: (paneId: string, lines: number) => Promise<string>;
  private readonly now: () => number;

  constructor(opts: ScreenCacheOptions = {}) {
    this.maxAgeMs = opts.maxAgeMs ?? 15_000;
    this.minGapMs = opts.minGapMs ?? 2_000;
    this.read = opts.read ?? readPane;
    this.now = opts.now ?? Date.now;
  }

  /** The last `lines` lines of `paneId`'s screen. */
  async get(paneId: string, lines: number, signal: string): Promise<string> {
    const e = this.entries.get(paneId);
    const age = e ? this.now() - e.at : Infinity;
    if (e && e.lines >= lines && (age < this.minGapMs || (e.signal === signal && age < this.maxAgeMs))) {
      stats.screenCacheHit();
      return tail(e.text, lines);
    }
    const pending = this.inflight.get(paneId);
    if (pending) {
      stats.screenCoalesced();
      return tail(await pending, lines);
    }
    const want = Math.max(lines, e?.lines ?? 0);
    const p = this.read(paneId, want).finally(() => this.inflight.delete(paneId));
    this.inflight.set(paneId, p);
    const text = await p;
    stats.screenRead(text.length);
    this.entries.set(paneId, { text, lines: want, signal, at: this.now() });
    return tail(text, lines);
  }

  /** A pane that closed. */
  drop(paneId: string) {
    this.entries.delete(paneId);
  }

  panes(): Iterable<string> {
    return this.entries.keys();
  }
}

/** The last `lines` lines of `text`. */
function tail(text: string, lines: number): string {
  const all = text.split('\n');
  return all.length <= lines ? text : all.slice(-lines).join('\n');
}
