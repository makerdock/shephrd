/**
 * Where the time of a Session start goes: one `[spawn]` log line per spawn, with every stage's own milliseconds and when it
 * began, so overlapping stages can be told from serial ones. Pure: the clock is passed in, nothing is read or written.
 *
 *   [spawn] cloud ok request=req_ab12 total=24100ms enrich=20300@40 create=8100@45 setup=9200@8145 launch=1700@20340 …
 *
 * `name=<ms>@<start>`: the stage took `ms`, starting `start` ms after the spawn did. `box.*` are the setup script's own
 * timings, measured inside the box (no start). `!` marks a stage that failed, `…` one still running when the line was made.
 */
import { redact } from '../redact.ts';

/**
 * Why a step failed, for one log line or a `[report]`: secrets redacted, whitespace and control characters collapsed to
 * single spaces (one line, journald-safe), cut at `max` characters.
 */
export function errorReason(err: unknown, max = 200): string {
  const raw = err instanceof Error ? err.message : String(err);
  // eslint-disable-next-line no-control-regex
  const one = redact(raw).replace(/[\u0000-\u001f\u007f\s]+/g, ' ').trim();
  return one.length > max ? `${one.slice(0, max - 1)}…` : one;
}

export interface StageTime {
  name: string;
  /** Ms after the spawn began; absent for a stage measured elsewhere (inside the box). */
  at?: number;
  /** Null while it is still running. */
  ms: number | null;
  failed?: boolean;
}

export function timingLine(where: string, ok: boolean, totalMs: number, stages: readonly StageTime[], ref?: string, err?: unknown): string {
  const one = (s: StageTime) => `${s.name}=${s.ms === null ? '…' : Math.round(s.ms)}${s.failed ? '!' : ''}${s.at === undefined ? '' : `@${Math.round(s.at)}`}`;
  return [`[spawn] ${where} ${ok ? 'ok' : 'failed'}`, ...(ref ? [`request=${ref}`] : []), `total=${Math.round(totalMs)}ms`, ...stages.map(one), ...(!ok && err !== undefined ? [`err=${JSON.stringify(errorReason(err))}`] : [])].join(' ');
}

export class SpawnTimer {
  readonly stages: StageTime[] = [];
  private readonly now: () => number;
  private readonly began: number;

  constructor(now: () => number = Date.now) {
    this.now = now;
    this.began = now();
  }

  /** Run `fn` as the stage `name`. Its value or error passes through unchanged. */
  async stage<T>(name: string, fn: () => Promise<T>): Promise<T> {
    const at = this.now() - this.began;
    const s: StageTime = { name, at, ms: null };
    this.stages.push(s);
    try {
      return await fn();
    } catch (err) {
      s.failed = true;
      throw err;
    } finally {
      s.ms = this.now() - this.began - at;
    }
  }

  /** Stages timed elsewhere (the box's own). */
  add(stages: readonly StageTime[]): void {
    this.stages.push(...stages);
  }

  line(where: string, ok: boolean, ref?: string, err?: unknown): string {
    return timingLine(where, ok, this.now() - this.began, this.stages, ref, err);
  }
}
