import { execFile } from 'node:child_process';
import { createRequire } from 'node:module';
import { query } from '@anthropic-ai/claude-agent-sdk';
import { headlessEnv, spawnHeadless } from './scope.ts';

/**
 * The cheapest model run that works: one tool-less Haiku turn on your Claude Code login, not persisted, with no
 * settings loaded. Used by routines' yes/no checks, the close button's summary and artifact quick actions (which pin
 * `claude-haiku-5-5`). Resolves to the reply text ('' when
 * the turn ends without a successful result) and throws when the run itself fails. A cold call takes ~10 s (the CLI
 * starts), a warm one ~2 s. Aborting `opts.signal` stops the run (idea naming's timeout, `ideas/naming.ts`).
 * Measured: most of "cold" is the first launch of a newly installed CLI binary (macOS checks a new executable once,
 * ~2.5 s, before it runs), so a redeploy's first turn took ~5 s against ~2 s warm. `warmCheapModel` pays that at start.
 */
export async function askHaiku(prompt: string, model = 'haiku', opts: { signal?: AbortSignal } = {}): Promise<string> {
  let abortController: AbortController | undefined;
  if (opts.signal) {
    const ac = new AbortController();
    if (opts.signal.aborted) ac.abort();
    else opts.signal.addEventListener('abort', () => ac.abort(), { once: true });
    abortController = ac;
  }
  const q = query({ prompt, options: { model, maxTurns: 1, tools: [], persistSession: false, settingSources: [], env: headlessEnv(), spawnClaudeCodeProcess: spawnHeadless, abortController } });
  let out = '';
  for await (const m of q) if (m.type === 'result' && m.subtype === 'success') out = m.result;
  return out;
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
