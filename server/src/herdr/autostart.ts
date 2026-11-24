import { spawn } from 'node:child_process';
import { EventEmitter } from 'node:events';
import os from 'node:os';
import path from 'node:path';
import type { HerdrStart } from '@shephrd/shared';
import { HerdrError, ping } from './client.ts';

/**
 * Starts herdr when no herdr server answers on Shephrd's socket, so Shephrd works without a manual `herdr` first.
 *
 * - **Detect** (`probeHerdr`): `ping` on the socket. A pong is `live`. No socket file (`ENOENT`) or a socket nobody
 *   listens on (`ECONNREFUSED`, a stale file left by a herdr that died) is `absent`. Anything else (a timeout, a
 *   permission error) is `unresponsive`: something holds the socket, so starting a second server is never right.
 * - **Start** (`herdrServerCommand`, `spawnDetached`): `herdr server` (headless), in its own session (`detached`, which
 *   is `setsid`), stdio ignored, unref'd: it outlives this process and launchd's restart of it. herdr removes a stale
 *   socket file itself and refuses to start when a server already runs (`error: herdr server is already running`).
 * - **Wait**: ping with backoff until it answers, up to `waitMs` (12 s).
 * - **Never in a loop**: one attempt at a time (concurrent callers share it), and at most one start per `minIntervalMs`
 *   (5 min). Startup calls `ensure('startup')`; the watcher's every failed reconnect calls `ensure('reconnect')`, which
 *   is a cheap ping until the interval has passed.
 *
 * `SHEPHRD_HERDR_AUTOSTART=0` turns it off. `HERDR_BIN` picks the binary (default `herdr` on PATH).
 */

export type HerdrProbe = 'live' | 'absent' | 'unresponsive';

/** What `ensure` did: herdr was up, Shephrd started it, it was skipped (rate limit, unresponsive, off), or it failed. */
export type EnsureResult = 'live' | 'started' | 'skipped' | 'failed';

export async function probeHerdr(socketPath: string, timeoutMs = 2000): Promise<HerdrProbe> {
  try {
    await ping(timeoutMs, socketPath);
    return 'live';
  } catch (err) {
    const errno = err instanceof HerdrError ? err.errno : undefined;
    return errno === 'ENOENT' || errno === 'ECONNREFUSED' ? 'absent' : 'unresponsive';
  }
}

export interface HerdrCommand {
  args: string[];
  /** Set on the child's env (on top of this process's env, minus the pane's `HERDR_*`). */
  env: Record<string, string>;
}

/**
 * How to start the herdr server that owns `socketPath`. herdr's default session (`~/.config/herdr/herdr.sock`) is
 * `herdr server`; a named session's socket (`~/.config/herdr/sessions/<name>/herdr.sock`) is
 * `herdr --session <name> server`; any other path is `herdr server` with `HERDR_SOCKET_PATH` set to it.
 */
export function herdrServerCommand(socketPath: string, home = os.homedir()): HerdrCommand {
  const root = path.join(home, '.config', 'herdr');
  const sock = path.resolve(socketPath);
  if (sock === path.join(root, 'herdr.sock')) return { args: ['server'], env: {} };
  const rel = path.relative(path.join(root, 'sessions'), sock).split(path.sep);
  if (rel.length === 2 && rel[1] === 'herdr.sock' && rel[0] && !rel[0].startsWith('.')) {
    return { args: ['--session', rel[0], 'server'], env: {} };
  }
  return { args: ['server'], env: { HERDR_SOCKET_PATH: sock } };
}

/**
 * The child's env: this process's, minus the `HERDR_*` a herdr pane sets (Shephrd run by hand inside herdr would
 * otherwise hand the new server another pane's ids), plus `extra`.
 */
export function childEnv(base: NodeJS.ProcessEnv, extra: Record<string, string>): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = {};
  for (const [k, v] of Object.entries(base)) if (!k.startsWith('HERDR_') && k !== 'TERM_PROGRAM') env[k] = v;
  return { ...env, ...extra };
}

/** Spawns `bin args` in its own session, detached from this process. Resolves with its pid once it has spawned. */
export function spawnDetached(bin: string, cmd: HerdrCommand, cwd = os.homedir()): Promise<number> {
  return new Promise((resolve, reject) => {
    const child = spawn(bin, cmd.args, { cwd, env: childEnv(process.env, cmd.env), detached: true, stdio: 'ignore' });
    child.once('error', reject);
    child.once('spawn', () => {
      child.unref();
      resolve(child.pid ?? -1);
    });
  });
}

export interface AutostartOptions {
  socketPath: string;
  bin?: string;
  enabled?: boolean;
  waitMs?: number;
  minIntervalMs?: number;
  probe?: (socketPath: string) => Promise<HerdrProbe>;
  start?: (bin: string, cmd: HerdrCommand) => Promise<number>;
  now?: () => number;
  sleep?: (ms: number) => Promise<void>;
  log?: (line: string) => void;
}

/** Emits `status` (`HerdrStart | null`) when an attempt starts, fails, or herdr answers again. */
export class HerdrAutostart extends EventEmitter {
  status: HerdrStart | null = null;
  readonly socketPath: string;
  private readonly bin: string;
  private readonly enabled: boolean;
  private readonly waitMs: number;
  private readonly minIntervalMs: number;
  private readonly probe: (socketPath: string) => Promise<HerdrProbe>;
  private readonly start: (bin: string, cmd: HerdrCommand) => Promise<number>;
  private readonly now: () => number;
  private readonly sleep: (ms: number) => Promise<void>;
  private readonly log: (line: string) => void;
  private inflight: Promise<EnsureResult> | null = null;
  private lastStartAt = -Infinity;
  private warnedUnresponsive = false;

  constructor(opts: AutostartOptions) {
    super();
    this.socketPath = opts.socketPath;
    this.bin = opts.bin ?? 'herdr';
    this.enabled = opts.enabled ?? true;
    this.waitMs = opts.waitMs ?? 12_000;
    this.minIntervalMs = opts.minIntervalMs ?? 5 * 60_000;
    this.probe = opts.probe ?? ((s) => probeHerdr(s));
    this.start = opts.start ?? spawnDetached;
    this.now = opts.now ?? Date.now;
    this.sleep = opts.sleep ?? ((ms) => new Promise((r) => setTimeout(r, ms)));
    this.log = opts.log ?? ((line) => console.log(line));
  }

  /** Make sure a herdr server answers, starting one if none does and the rate limit allows. One attempt at a time. */
  ensure(reason: 'startup' | 'reconnect'): Promise<EnsureResult> {
    if (!this.enabled) return Promise.resolve('skipped');
    this.inflight ??= this.attempt(reason).finally(() => {
      this.inflight = null;
    });
    return this.inflight;
  }

  private setStatus(s: HerdrStart | null) {
    this.status = s;
    this.emit('status', s);
  }

  private async attempt(reason: 'startup' | 'reconnect'): Promise<EnsureResult> {
    const probe = await this.probe(this.socketPath);
    if (probe === 'live') {
      this.warnedUnresponsive = false;
      if (this.status) this.setStatus(null);
      return 'live';
    }
    if (probe === 'unresponsive') {
      if (!this.warnedUnresponsive) {
        this.warnedUnresponsive = true;
        this.log(`[herdr] the herdr socket ${this.socketPath} exists but doesn't answer; not starting a second herdr`);
      }
      return 'skipped';
    }
    const at = this.now();
    if (at - this.lastStartAt < this.minIntervalMs) return 'skipped';
    this.lastStartAt = at;

    const cmd = herdrServerCommand(this.socketPath);
    this.setStatus({ state: 'starting', message: null, at });
    let pid: number;
    try {
      pid = await this.start(this.bin, cmd);
    } catch (err) {
      const e = err as NodeJS.ErrnoException;
      const message = e.code === 'ENOENT' ? `${this.bin} isn't installed or isn't on PATH` : e.message;
      this.log(`[herdr] couldn't start herdr (${reason}): ${message}`);
      this.setStatus({ state: 'failed', message, at });
      return 'failed';
    }
    this.log(`[herdr] no herdr server answered on ${this.socketPath}; started \`${this.bin} ${cmd.args.join(' ')}\` (pid ${pid}, ${reason})`);

    let delay = 150;
    while (this.now() - at < this.waitMs) {
      await this.sleep(delay);
      delay = Math.min(delay * 2, 2000);
      if ((await this.probe(this.socketPath)) === 'live') {
        this.setStatus(null);
        return 'started';
      }
    }
    const message = `herdr didn't answer within ${Math.round(this.waitMs / 1000)} s of starting`;
    this.log(`[herdr] ${message}; next try in ${Math.round(this.minIntervalMs / 60_000)} min at the earliest`);
    this.setStatus({ state: 'failed', message, at });
    return 'failed';
  }
}
