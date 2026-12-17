import { execFile } from 'node:child_process';
import { createRequire } from 'node:module';
import os from 'node:os';
import { query, startup, type Options, type WarmQuery } from '@anthropic-ai/claude-agent-sdk';
import { headlessEnv, spawnHeadless } from './scope.ts';

/**
 * The cheapest model run that works: one tool-less Haiku turn on your Claude Code login, not persisted, with no
 * settings loaded. Used by routines' yes/no checks, the close button's summary and artifact quick actions (which pin
 * `claude-haiku-5-5`). Resolves to the reply text ('' when
 * the turn ends without a successful result) and throws when the run itself fails. Most of a call is the CLI starting:
 * the default model's calls take a process `WarmPool` already started when there is one, and fall back to a cold start on
 * any failure. Aborting `opts.signal` stops the run (idea naming's timeout, `ideas/naming.ts`).
 * Measured: most of "cold" is the first launch of a newly installed CLI binary (macOS checks a new executable once,
 * ~2.5 s, before it runs), so a redeploy's first turn took ~5 s against ~2 s warm. `warmCheapModel` pays that at start.
 */
export async function askHaiku(prompt: string, model: string = DEFAULT_MODEL, opts: { signal?: AbortSignal } = {}): Promise<string> {
  const warm = model === DEFAULT_MODEL ? pool : null;
  try {
    const out = await warm?.ask(prompt, opts.signal);
    return out ?? (await askCold(prompt, model, opts.signal));
  } finally {
    void warm?.fill(); // the next call's, started once this one no longer needs the CPU
  }
}

async function askCold(prompt: string, model: string, signal?: AbortSignal): Promise<string> {
  const ac = new AbortController();
  const unlink = follow(signal, ac);
  try {
    return (await readReply(query({ prompt, options: cheapOptions(model, ac) }))).text;
  } finally {
    unlink();
  }
}

const DEFAULT_MODEL = 'haiku';

/** The one call shape, cold and warm alike. */
const cheapOptions = (model: string, abortController: AbortController, env = headlessEnv()): Options => ({
  model,
  maxTurns: 1,
  tools: [],
  persistSession: false,
  settingSources: [],
  env,
  spawnClaudeCodeProcess: spawnHeadless,
  abortController,
});

/** `ac` aborts when `signal` does. Returns the unlink. */
function follow(signal: AbortSignal | undefined, ac: AbortController): () => void {
  if (!signal) return () => {};
  const stop = () => ac.abort();
  if (signal.aborted) stop();
  else signal.addEventListener('abort', stop, { once: true });
  return () => signal.removeEventListener('abort', stop);
}

type ReplyMessage = { type: string; subtype?: string; result?: string; is_error?: boolean };

/** The turn's text ('' without a successful result); `ok` false when the result is an error one (a stale login, say). */
async function readReply(q: AsyncIterable<unknown>): Promise<{ text: string; ok: boolean }> {
  let text = '';
  let ok = false;
  for await (const raw of q) {
    const m = raw as ReplyMessage;
    if (m.type !== 'result') continue;
    ok = m.subtype === 'success' && !m.is_error;
    if (m.subtype === 'success') text = m.result ?? '';
  }
  return { text, ok };
}

// ---- Warm processes ---------------------------------------------------------------------------------------

/** A warm process nobody used for this long is closed (it holds memory); the next call starts cold and refills. */
export const WARM_IDLE_MS = 10 * 60_000;
/** How often a waiting process is checked against the idle limit and the machine's load. */
const WARM_CHECK_MS = 30_000;

export interface WarmDeps {
  /** The SDK's `startup()`: the CLI spawned and its handshake done. */
  start(options: Options): Promise<Pick<WarmQuery, 'query' | 'close'>>;
  /** True while the machine is short of memory or overloaded: no process is started, and a waiting one is closed. */
  busy(): boolean;
  env?(): Record<string, string | undefined>;
  now?(): number;
  idleMs?: number;
}

interface WarmRun {
  proc: Pick<WarmQuery, 'query' | 'close'>;
  ac: AbortController;
  at: number;
  /** The environment it was started with: a key changed since then must not be missed. */
  env: string;
}

/**
 * One pre-started CLI for the default cheap call (`startup()`; a `WarmQuery` answers once). `askHaiku` refills it after
 * each call; it is closed when unused for `idleMs` or when the machine gets busy. It ends with the server like every child
 * (`spawnHeadless` → `ownChild`). A call that finds none, or whose process fails, starts cold exactly as before.
 */
export class WarmPool {
  private deps: WarmDeps;
  private waiting: WarmRun | null = null;
  private starting = false;
  private closed = false;
  private timer: NodeJS.Timeout | null = null;

  constructor(deps: WarmDeps) {
    this.deps = deps;
  }

  private now = () => this.deps.now?.() ?? Date.now();
  private env = () => this.deps.env?.() ?? headlessEnv();

  get ready(): boolean {
    return this.waiting !== null;
  }

  /** Starts a process unless one is there, starting, or the machine is busy. Never throws. */
  async fill(): Promise<void> {
    if (this.closed || this.waiting || this.starting || this.deps.busy()) return;
    this.starting = true;
    const env = this.env();
    const ac = new AbortController();
    try {
      const proc = await this.deps.start(cheapOptions(DEFAULT_MODEL, ac, env));
      if (this.closed) return proc.close();
      this.waiting = { proc, ac, at: this.now(), env: JSON.stringify(env) };
      this.timer ??= setInterval(() => this.check(), WARM_CHECK_MS);
      this.timer.unref?.();
    } catch (err) {
      console.warn(`[cheap-model] no warm process: ${(err as Error).message}`);
    } finally {
      this.starting = false;
    }
  }

  /** The reply from a warm process, or null: the caller starts cold. Throws only when `signal` aborted the call. */
  async ask(prompt: string, signal?: AbortSignal): Promise<string | null> {
    const run = this.take();
    if (!run) return null;
    const unlink = follow(signal, run.ac);
    try {
      const r = await readReply(run.proc.query(prompt));
      if (signal?.aborted) throw signal.reason;
      return r.ok ? r.text : null;
    } catch (err) {
      if (signal?.aborted) throw err;
      console.warn(`[cheap-model] the warm process failed, starting cold: ${(err as Error).message}`);
      return null;
    } finally {
      unlink();
    }
  }

  private take(): WarmRun | null {
    this.check();
    const run = this.waiting;
    if (!run) return null;
    if (run.env !== JSON.stringify(this.env())) {
      this.drop();
      return null;
    }
    this.waiting = null;
    this.stopTimer();
    return run;
  }

  private check() {
    if (this.waiting && (this.now() - this.waiting.at >= (this.deps.idleMs ?? WARM_IDLE_MS) || this.deps.busy())) this.drop();
  }

  private drop() {
    const run = this.waiting;
    this.waiting = null;
    this.stopTimer();
    try {
      run?.proc.close();
    } catch {
      // already gone
    }
  }

  private stopTimer() {
    if (this.timer) clearInterval(this.timer);
    this.timer = null;
  }

  close() {
    this.closed = true;
    this.drop();
  }
}

/** Off until the server turns it on (`index.ts`): scripts and tests never leave a process waiting. */
let pool: WarmPool | null = null;
/** Below this much free memory no process is kept (Linux counts reclaimable memory as free; a Mac is judged by the load guard). */
const MIN_FREE_BYTES = 1024 ** 3;

/** Keep one warm process for `askHaiku`'s default model from now on. `busy`: the load guard's word. */
export function enableWarmCheapModel(busy: () => boolean, deps: Partial<WarmDeps> = {}): WarmPool {
  pool?.close();
  pool = new WarmPool({
    start: (options) => startup({ options, initializeTimeoutMs: 30_000 }),
    busy: () => busy() || (process.platform === 'linux' && os.freemem() < MIN_FREE_BYTES),
    ...deps,
  });
  void pool.fill();
  return pool;
}

/** Back to cold starts only. */
export function disableWarmCheapModel() {
  pool?.close();
  pool = null;
}

/**
 * The Claude Code binary the Agent SDK launches: its per-platform package (`@anthropic-ai/claude-agent-sdk-<os>-<arch>`,
 * or the `-musl` one), resolved the way the SDK resolves it. Null when none is installed (the SDK then fails anyway).
 */
export function cheapModelBinary(platform: string = process.platform, arch: string = process.arch): string | null {
  const require = createRequire(import.meta.url);
  const exe = platform === 'win32' ? '.exe' : '';
  for (const pkg of [`${platform}-${arch}`, `${platform}-${arch}-musl`]) {
    try {
      return require.resolve(`@anthropic-ai/claude-agent-sdk-${pkg}/claude${exe}`);
    } catch {
      // not installed for this platform: try the next
    }
  }
  return null;
}

/** Runs a binary with args; resolves when it exits (an error is fine: the launch is what warms it). */
export type RunBinary = (file: string, args: string[]) => Promise<void>;

const runOnce: RunBinary = (file, args) =>
  new Promise((resolve) => {
    execFile(file, args, { timeout: 30_000, env: headlessEnv() }, () => resolve());
  });

/**
 * Warm the cheap model's path once, at server start, in the background: launch the SDK's CLI binary with `--version`
 * (no model call, no tokens, no login needed). The first launch of a newly installed binary is the slow part of a cold
 * turn, and it made the first idea after a redeploy miss idea naming's 5 s cap (#151). Never throws, never blocks: the
 * caller doesn't await it. Resolves to the time it took, or null when there is no binary.
 */
export async function warmCheapModel(run: RunBinary = runOnce, binary: string | null = cheapModelBinary()): Promise<number | null> {
  if (!binary) return null;
  const t = Date.now();
  try {
    await run(binary, ['--version']);
  } catch {
    // a failed launch still warmed what it could; askHaiku reports real failures itself
  }
  return Date.now() - t;
}
