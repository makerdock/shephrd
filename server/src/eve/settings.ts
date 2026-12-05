import { envValue } from '../secrets/env.ts';
import { keyValue } from '../secrets/registry.ts';
import { orchestratorHarnessStatus } from '../workspace-agent/orchestrator-harness.ts';

/**
 * What model the eve orchestrator runs on (eve-agent/agent/agent.ts reads these as `SHEPHRD_EVE_*`). Each value comes
 * from the server's env first, then Shephrd's env file (`secrets/env.ts`), then the default:
 *
 * - model: the harness setting's `model` (Settings → Orchestrator, `PUT /api/orchestrator/harness`), else
 *   `SHEPHRD_EVE_MODEL`, else `subq-savant-1.4`.
 * - base URL: `SHEPHRD_EVE_BASE_URL`, else SubQ's `https://api.subq.ai/v1`. Any OpenAI Chat Completions endpoint works.
 * - key: `SHEPHRD_EVE_API_KEY`, else `SUBQ_API_KEY`, through the secrets registry (`secrets/registry.ts` `eve`). Passed only to the eve process; never in a route, log or event.
 * - compaction window: `SHEPHRD_EVE_CONTEXT_TOKENS` (eve's default here is 400k).
 */
export const DEFAULT_EVE_BASE_URL = 'https://api.subq.ai/v1';
export const DEFAULT_EVE_MODEL = 'subq-savant-1.4';

export interface EveModelSettings {
  baseUrl: string;
  model: string;
  apiKey: string | null;
  contextTokens: string | null;
}

export function eveModelSettings(env: NodeJS.ProcessEnv = process.env): EveModelSettings {
  const v = (name: string) => envValue(name, env).value;
  return {
    baseUrl: v('SHEPHRD_EVE_BASE_URL') ?? DEFAULT_EVE_BASE_URL,
    model: orchestratorHarnessStatus().model ?? v('SHEPHRD_EVE_MODEL') ?? DEFAULT_EVE_MODEL,
    apiKey: keyValue('eve', env),
    contextTokens: v('SHEPHRD_EVE_CONTEXT_TOKENS'),
  };
}
