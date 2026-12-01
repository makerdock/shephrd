/**
 * Which driver and harness the headless Workspace agent runs on (`server/src/workspace-agent/orchestrator-harness.ts`,
 * `<dataDir>/orchestrator-harness.json`): the embedded Claude Agent SDK (`sdk` — full fidelity: user
 * skills, hooks, Needs-you approval cards) or acpx (`acpx`) driving Claude Code or Codex as a harness, for when the
 * SDK's Anthropic-shaped pipe degrades a third-party endpoint or a non-Claude model is wanted
 * (docs/plans/orchestrator-harness.md).
 *
 * `GET /api/orchestrator/harness` → `OrchestratorHarnessStatus`. `PUT /api/orchestrator/harness` with a PATCH body:
 * each field absent leaves it alone, `null` clears it back to the default.
 *
 * The default is acpx on the primary harness (Codex initially). Changes apply after queued turns finish, without a
 * server restart. Native resume IDs stay with their driver; a bounded transcript handoff, ledger and memory carry
 * context into a fresh session. Selecting a harness also updates the primary and queues open local sessions for migration.
 */

/** The driver implementations: the embedded Claude Agent SDK, or acpx driving a harness CLI. */
export type OrchestratorDriver = 'sdk' | 'acpx';

/** The harnesses acpx can drive for the orchestrator. */
export type OrchestratorHarness = 'claude' | 'codex' | 'devin';

export interface OrchestratorHarnessUpdate {
  /** `sdk` or `acpx` (default); null clears back to `acpx`. */
  driver?: OrchestratorDriver | null;
  /** Claude, Codex or Devin; null follows the primary. Meaningless while driver is `sdk`. */
  harness?: OrchestratorHarness | null;
  /** An optional `--model` override for the acpx harness; null uses the harness's own default. */
  model?: string | null;
}

export interface OrchestratorHarnessStatus {
  /** The driver in effect. */
  driver: OrchestratorDriver;
  /** The acpx harness in effect (meaningless while driver is `sdk`). */
  harness: OrchestratorHarness;
  /** The `--model` override in effect; null = the harness's own default. */
  model: string | null;
}
