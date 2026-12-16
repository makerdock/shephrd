import type { OrchestratorHarnessStatus } from '@shephrd/shared';
import { which } from '../pa/acpx.ts';
import { keyValue } from '../secrets/registry.ts';

/**
 * The check a config change passes before anything is written or stopped (docs/plans/live-agent-config.md):
 * `parseOrchestratorHarness` only checks shape, so a Codex pick on a machine with no `codex`, or eve with no key, used to
 * save fine and fail at the agent's next start. A failure here is a 422 with a plain reason; the config file is untouched
 * and no agent is reconfigured.
 */

export interface PreflightFailure {
  /** Which check failed, for the app to point at a row: `harness`, `key` or `endpoint`. */
  check: 'harness' | 'key' | 'endpoint';
  reason: string;
}

export interface PreflightDeps {
  /** The command on PATH, or null. */
  which: (bin: string) => string | null;
  /** The key behind the registry id (`eve`), or null. */
  key: (id: string) => string | null;
  /** The endpoint answered at all (any HTTP status): false = unreachable or timed out. */
  reach: (url: string, timeoutMs: number) => Promise<boolean>;
}

export const PREFLIGHT_ENDPOINT_MS = 4000;

export const realPreflightDeps: PreflightDeps = {
  which,
  key: (id) => keyValue(id),
  reach: async (url, timeoutMs) => {
    try {
      await fetch(url, { method: 'HEAD', signal: AbortSignal.timeout(timeoutMs) });
      return true; // 401, 404 and 405 all mean something is listening.
    } catch {
      return false;
    }
  },
};

const HARNESS_BIN: Record<string, string> = { codex: 'codex', devin: 'devin' };

/**
 * `next` is the status the change would produce. `endpoint` is a Claude endpoint being set (the model route), probed
 * unless `skipEndpoint` (the user chose Save anyway: a slow or rate-limited endpoint must not block a good config).
 */
export async function preflightOrchestratorConfig(
  next: OrchestratorHarnessStatus | null,
  opts: { endpoint?: string | null; skipEndpoint?: boolean } = {},
  deps: PreflightDeps = realPreflightDeps,
): Promise<PreflightFailure | null> {
  if (next?.driver === 'acpx') {
    const bin = HARNESS_BIN[next.harness];
    if (bin && !deps.which(bin)) return { check: 'harness', reason: `${bin} isn't installed on this server, so the Workspace agent couldn't start on it.` };
  }
  if (next?.driver === 'eve' && !deps.key('eve')) return { check: 'key', reason: 'eve has no API key. Add one in Settings → Keys & secrets first.' };
  if (opts.endpoint && !opts.skipEndpoint && !(await deps.reach(opts.endpoint, PREFLIGHT_ENDPOINT_MS))) {
    return { check: 'endpoint', reason: `${new URL(opts.endpoint).host} didn't answer within ${PREFLIGHT_ENDPOINT_MS / 1000} seconds.` };
  }
  return null;
}
