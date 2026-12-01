/**
 * Which Anthropic Messages-compatible endpoint the headless Workspace agent runs on
 * (`server/src/workspace-agent/model.ts`, `<dataDir>/orchestrator-model.json`).
 *
 * `GET /api/orchestrator/model` → `OrchestratorModelStatus`. `PUT /api/orchestrator/model` with a PATCH body: each
 * field absent leaves it alone, `null` clears it, a string sets it. All-null (or all-default) means Anthropic with
 * the local Claude login.
 *
 * The setting is global to Shephrd. Saving drains running Workspace turns and applies it to the next input without
 * restarting the server. These endpoint settings apply only to Claude; Codex and Devin keep their own model and login.
 */

export interface OrchestratorModelUpdate {
  /** Anthropic Messages-compatible endpoint (e.g. `https://api.z.ai/api/anthropic`); null clears back to Anthropic. */
  baseUrl?: string | null;
  /** The model id as the endpoint knows it (e.g. `zai-org/GLM-5.3`); null returns to the Claude default. */
  model?: string | null;
  /** The endpoint's bearer token, sent once and never returned; null clears it. */
  token?: string | null;
}

export interface OrchestratorModelStatus {
  /** The endpoint in effect (env wins over the settings file); null = Anthropic. */
  baseUrl: string | null;
  /** The model in effect; null = the harness's own default. */
  model: string | null;
  /** Where the effective token comes from: the settings file, the server env, the env file, or nowhere. */
  tokenSource: 'file' | 'env' | 'env-file' | null;
  /**
   * Fields the server's environment or env file (`SHEPHRD_ORCHESTRATOR_*`) decides, so a PUT can't change them.
   * The app renders those rows read-only.
   */
  envOverrides: { baseUrl: boolean; model: boolean; token: boolean };
}
