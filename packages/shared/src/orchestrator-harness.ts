/**
 * Which driver and harness the headless Workspace agent runs on (`server/src/workspace-agent/orchestrator-harness.ts`,
 * `<dataDir>/orchestrator-harness.json`): the embedded Claude Agent SDK (`sdk` — full fidelity: user
 * skills, hooks, Needs-you approval cards) or acpx (`acpx`) driving Codex or Devin, for when a non-Claude model is wanted
 * (docs/plans/orchestrator-harness.md).
 *
 * `GET /api/orchestrator/harness` → `OrchestratorHarnessStatus`. `PUT /api/orchestrator/harness` with a PATCH body:
 * each field absent leaves it alone, `null` clears it back to the default.
 *
 * The harness decides the driver: Claude is always `sdk`, Codex and Devin are always `acpx` (a saved or sent acpx + claude
 * is read as `sdk`), eve is always `eve`. Choosing eve leaves the primary Session harness alone. The default follows the primary harness (Claude initially). Changes apply after queued turns finish, without a
 * server restart. Native resume IDs stay with their driver; a bounded transcript handoff, ledger and memory carry
 * context into a fresh session. Selecting a harness also updates the primary and queues open local sessions for migration.
 */

/**
 * The driver implementations: the embedded Claude Agent SDK (Claude), acpx driving a harness CLI (Codex, Devin), or
 * `eve`: Vercel eve on an OpenAI-compatible model (SubQ by default), run by the server from `eve-agent/`.
 */
export type OrchestratorDriver = 'sdk' | 'acpx' | 'eve';

/** The harnesses the orchestrator can run on. `eve` runs only on the `eve` driver and is never a Session harness. */
export type OrchestratorHarness = 'claude' | 'codex' | 'devin' | 'eve';

export interface OrchestratorHarnessUpdate {
  /** `sdk` always means Claude; `acpx` or null leaves it to `harness` (Claude still runs on the SDK). */
  driver?: OrchestratorDriver | null;
  /** Claude, Codex, Devin or eve; null follows the primary. Ignored while driver is `sdk` or `eve`. */
  harness?: OrchestratorHarness | null;
  /** An optional model override: acpx's `--model`, or eve's model id; null uses the harness's own default. */
  model?: string | null;
}

export interface OrchestratorHarnessStatus {
  /** The driver in effect. */
  driver: OrchestratorDriver;
  /** The harness in effect; `claude` exactly when driver is `sdk`. */
  harness: OrchestratorHarness;
  /**
   * The model override in effect: acpx's `--model`, eve's model id, or the Claude SDK's model; null = the harness's own
   * default. On `sdk` an endpoint model (orchestrator-model.json or `SHEPHRD_ORCHESTRATOR_MODEL`) still wins over it.
   */
  model: string | null;
  /** What runs while `model` is null, when the server knows it (eve's default model); absent or null = the harness decides. */
  defaultModel?: string | null;
}

/** One model a harness reports it can run. */
export interface OrchestratorModelOption {
  /** What goes in `model`. */
  id: string;
  /** A name to show, when the harness gives one. */
  name?: string;
  description?: string;
}

/**
 * `GET /api/orchestrator/models`: the models the harness in effect reports, asked of the harness itself (the Claude
 * Agent SDK's `supportedModels()` on a running Workspace agent). Empty when the harness can't list them or no agent is
 * running to ask: the app then offers a text field.
 */
export interface OrchestratorModelList {
  driver: OrchestratorDriver;
  harness: OrchestratorHarness;
  models: OrchestratorModelOption[];
}
