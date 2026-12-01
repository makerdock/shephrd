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
 * is read as `sdk`). The default follows the primary harness (Claude initially). Changes apply after queued turns finish, without a
 * server restart. Native resume IDs stay with their driver; a bounded transcript handoff, ledger and memory carry
 * context into a fresh session. Selecting a harness also updates the primary and queues open local sessions for migration.
 */

/** The driver implementations: the embedded Claude Agent SDK (Claude), or acpx driving a harness CLI (Codex, Devin). */
export type OrchestratorDriver = 'sdk' | 'acpx';

/** The harnesses the orchestrator can run on. */
export type OrchestratorHarness = 'claude' | 'codex' | 'devin';

export interface OrchestratorHarnessUpdate {
  /** `sdk` always means Claude; `acpx` or null leaves it to `harness` (Claude still runs on the SDK). */
  driver?: OrchestratorDriver | null;
  /** Claude, Codex or Devin; null follows the primary. Ignored while driver is `sdk`. */
  harness?: OrchestratorHarness | null;
  /** An optional `--model` override for the acpx harness; null uses the harness's own default. */
  model?: string | null;
}

export interface OrchestratorHarnessStatus {
  /** The driver in effect. */
  driver: OrchestratorDriver;
  /** The harness in effect; `claude` exactly when driver is `sdk`. */
  harness: OrchestratorHarness;
  /** The `--model` override in effect; null = the harness's own default, and always null on `sdk` (orchestrator-model.json decides there). */
  model: string | null;
}
