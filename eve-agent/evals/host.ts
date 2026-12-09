import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { randomBytes } from 'node:crypto';
import type { EvalCase, EvalHost } from '../../server/src/eve/eval-host.ts';

/**
 * Starts the eval host (server/src/eve/eval-host.ts) for an eval run without ever opening the live data dir.
 *
 * The server's modules read `SHEPHRD_DATA_DIR` once, at import (server/src/config.ts), and the store opens
 * `<dataDir>/shephrd.db` and runs its CREATE/ALTER TABLE statements at import too (store/db.ts, ledger.ts, …). So
 * nothing in evals/ may import a server module statically (types only): this file sets the env to a scratch folder
 * first, refuses to go on if the data dir would still be `~/.shephrd`, and only then loads the host with `import()`.
 * Test: test/eval-isolation.test.ts.
 */

export interface IsolatedEvalHost {
  host: EvalHost;
  /** The run's scratch folder: `data/` (the server's data dir), `memory/` (eve's file memory), `workspace/` (the sandbox cwd). */
  scratch: string;
}

/** The data dir a server module would open with this env (server/src/config.ts `dataDir`). */
export function serverDataDir(env: NodeJS.ProcessEnv = process.env): string {
  return path.resolve(env.SHEPHRD_DATA_DIR ?? path.join(os.homedir(), '.shephrd'));
}

/** Throws unless `SHEPHRD_DATA_DIR` is set and points outside the live `~/.shephrd`. Pure. */
export function assertScratchDataDir(env: NodeJS.ProcessEnv = process.env, home: string = os.homedir()): void {
  const live = path.resolve(home, '.shephrd');
  const dir = env.SHEPHRD_DATA_DIR ? path.resolve(env.SHEPHRD_DATA_DIR) : '';
  if (!dir) throw new Error('evals: SHEPHRD_DATA_DIR is not set, so the server modules would open the live ~/.shephrd');
  if (dir === live || dir.startsWith(live + path.sep)) throw new Error(`evals: SHEPHRD_DATA_DIR (${dir}) is inside the live ${live}; refusing to load the server modules`);
}

/**
 * Point this process (and the eve server it starts, which inherits the env) at a new scratch folder and a throwaway
 * secret, then load and start the eval host. The order is the point: env first, guard, then the server modules.
 */
export async function startIsolatedEvalHost(cases: Record<string, EvalCase>): Promise<IsolatedEvalHost> {
  const scratch = fs.mkdtempSync(path.join(os.tmpdir(), 'shephrd-eve-eval-'));
  process.env.SHEPHRD_DATA_DIR = path.join(scratch, 'data');
  process.env.SHEPHRD_EVE_MEMORY_DIR = path.join(scratch, 'memory');
  process.env.SHEPHRD_EVE_SECRET = randomBytes(24).toString('hex');
  const cwd = path.join(scratch, 'workspace');
  fs.mkdirSync(cwd);
  assertScratchDataDir();
  const { startEvalHost } = await import('../../server/src/eve/eval-host.ts');
  const host = await startEvalHost(cases, process.env.SHEPHRD_EVE_SECRET, cwd);
  process.env.SHEPHRD_PORT = String(host.port);
  return { host, scratch };
}

export async function stopIsolatedEvalHost(context: IsolatedEvalHost | undefined): Promise<void> {
  await context?.host.close();
  if (context) fs.rmSync(context.scratch, { recursive: true, force: true });
}
