/**
 * Which driver and harness the headless Workspace agent runs on (`server/src/workspace-agent/orchestrator-harness.ts`,
 * `<dataDir>/orchestrator-harness.json`): the embedded Claude Agent SDK (`sdk`, the default — full fidelity: user
 * skills, hooks, Needs-you approval cards) or acpx (`acpx`) driving Claude Code or Codex as a harness, for when the
 * SDK's Anthropic-shaped pipe degrades a third-party endpoint or a non-Claude model is wanted
 * (docs/plans/orchestrator-harness.md).
 *
 * `GET /api/orchestrator/harness` → `OrchestratorHarnessStatus`. `PUT /api/orchestrator/harness` with a PATCH body:
 * each field absent leaves it alone, `null` clears it back to the default.
 *
 * The setting is global to Shephrd and applies to every Workspace agent's next (re)start, like the endpoint setting.
 * A harness switch starts a fresh session: conversations don't port (the real state is in the ledger and memory,
 * re-injected every turn), and the ledger records which driver a session id belongs to so it is never resumed on
 * the wrong harness.
 */

/** The driver implementations: the embedded Claude Agent SDK, or acpx driving a harness CLI. */
export type OrchestratorDriver = 'sdk' | 'acpx';

/** The harnesses acpx can drive for the orchestrator. */
export type OrchestratorHarness = 'claude' | 'codex';

export interface OrchestratorHarnessUpdate {
  /** `sdk` (default) or `acpx`; null clears back to `sdk`. */
  driver?: OrchestratorDriver | null;
  /** The acpx harness: `claude` (default) or `codex`; null clears back to `claude`. Meaningless while driver is `sdk`. */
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
