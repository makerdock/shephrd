import { defineEvalConfig } from 'eve/evals';
import { CASES } from './fixtures.ts';
import { startIsolatedEvalHost, stopIsolatedEvalHost } from './host.ts';

/**
 * Before eve starts its dev server (so the server inherits this env): a stand-in for the shephrd server that serves the
 * real system prompt and tool catalog with fixed tool results (server/src/eve/eval-host.ts, fixtures.ts), a throwaway
 * secret the eval client and the agent's channel share, and scratch dirs. Nothing here touches ~/.shephrd or port 4848:
 * no server module is imported here (they open the database at import), host.ts loads them only after the env points at
 * the scratch data dir, and the `eval` script sets a temp `SHEPHRD_DATA_DIR` before node starts as well.
 * The model comes from the usual `SHEPHRD_EVE_BASE_URL` / `SHEPHRD_EVE_MODEL` / `SHEPHRD_EVE_API_KEY`.
 */
export default defineEvalConfig({
  setup: () => startIsolatedEvalHost(CASES),
  teardown: (context) => stopIsolatedEvalHost(context),
  // The eve channel (agent/channels/eve.ts) accepts only this bearer, plus X-Shephrd-Workspace, sent per session (lib.ts).
  targetAuth: () => ({ bearer: () => process.env.SHEPHRD_EVE_SECRET ?? '' }),
  timeoutMs: 180_000,
  maxConcurrency: 3,
});
