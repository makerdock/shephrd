import type { OrchestratorHarnessStatus, OrchestratorModelList, OrchestratorModelOption } from '@shephrd/shared';
import { DEFAULT_EVE_MODEL } from '../eve/settings.ts';
import { orchestratorHarnessStatus } from './orchestrator-harness.ts';

/**
 * What the Mac's model picker needs beyond the stored setting (`GET`/`PUT /api/orchestrator/harness`,
 * `GET /api/orchestrator/models`). The list is the harness's own: no model names live in Shephrd. eve is the one place
 * Shephrd names a default model (`DEFAULT_EVE_MODEL`), so it is reported as `defaultModel` while `model` is null.
 */

/** The stored setting plus `defaultModel`. Kept out of `orchestratorHarnessStatus()` itself, which eve/settings.ts imports. */
export function orchestratorHarnessView(env: NodeJS.ProcessEnv = process.env): OrchestratorHarnessStatus {
  const s = orchestratorHarnessStatus();
  if (s.driver !== 'eve') return s;
  const fromEnv = (env.SHEPHRD_EVE_MODEL ?? '').trim();
  return { ...s, defaultModel: fromEnv || DEFAULT_EVE_MODEL };
}

/** Anything that can say which models its running harness offers (a `WorkspaceAgent`). */
export interface ModelSource {
  listModels(): Promise<{ kind: 'sdk' | 'acpx' | 'eve'; models: OrchestratorModelOption[] } | null>;
}

let cache: { key: string; at: number; models: OrchestratorModelOption[] } | null = null;
const TTL_MS = 60_000;
const ASK_MS = 4_000;

/**
 * Ask the running Workspace agents of the driver in effect, first answer wins, for at most a few seconds. A harness that
 * can't say, or no agent running, answers an empty list: the app falls back to a text field. A good answer is kept for a
 * minute so opening the picker doesn't poll the harness.
 */
export async function listOrchestratorModels(agents: ModelSource[], now = Date.now()): Promise<OrchestratorModelList> {
  const { driver, harness } = orchestratorHarnessStatus();
  const key = `${driver}:${harness}`;
  if (cache && cache.key === key && now - cache.at < TTL_MS) return { driver, harness, models: cache.models };
  for (const a of agents) {
    const answer = await Promise.race([a.listModels().catch(() => null), new Promise<null>((r) => setTimeout(() => r(null), ASK_MS).unref())]);
    if (answer && answer.kind === driver && answer.models.length) {
      cache = { key, at: now, models: answer.models };
      return { driver, harness, models: answer.models };
    }
  }
  return { driver, harness, models: [] };
}

/** Test seam: forget the kept list. */
export function resetOrchestratorModelCache() {
  cache = null;
}
