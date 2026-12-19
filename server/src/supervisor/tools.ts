import type { Fleet } from '../fleet.ts';
import type { OrchestratorToolDef } from '../workspace-agent/orchestrator-tools.ts';
import type { SupervisorCaps, SupervisorMode } from '@shephrd/shared';
import type { TurnBudget } from './limits.ts';
import { readTools } from './tools-read.ts';
import type { CloneDeps } from '../github/clone.ts';
import { cardTools } from './tools-cards.ts';
import { writeTools } from './tools-write.ts';
import { prodwatchTools } from './tools-prodwatch.ts';

/**
 * The Supervisor's tool registry: the one place its `def()` tools (workspace-agent/orchestrator-tools.ts) are listed,
 * harness-neutral like the Workspace agent's. The SDK driver wraps them in `tool()`; the acpx driver reaches them over
 * the stdio bridge (`GET /supervisor/tools`, `POST /supervisor/tools/call`).
 *
 * Starts empty. Later tickets append, so the diffs merge: `tools-read.ts` (T4, read tools) and `tools-write.ts`
 * (T5, write tools) each export a `(ctx) => OrchestratorToolDef[]` builder and add it to `TOOL_BUILDERS` below.
 */

/** What a Supervisor tool may reach: the fleet's state and its own mode, nothing of the harness. */
export interface SupervisorToolContext {
  readonly fleet: Fleet;
  /** The current mode (`off` never runs a tool; `read-only` is what write tools must check before acting). */
  mode(): SupervisorMode;
  /** The Workspace agents, as narrow as the write tools need: the Supervisor's instruction channel (`WorkspaceAgent.instruct`).
   * The three below are the write tools' (tools-write.ts); the read tools' context omits them and the write tools refuse without them. */
  readonly agents?: { get(workspaceId: string): { instruct(text: string, requestId: string, subject?: string): void; instructionPending?(requestId: string): boolean } };
  /** The user's message of the turn running now, or null when the turn began with a `[report]` (no consent from one). */
  userTurn?(): string | null;
  /** Ask the user to confirm on a card and wait for the answer (`SupervisorAgent.ask`): true when they said yes. */
  confirm?(question: string, detail: string): Promise<boolean>;
  /** The turn's instruction count (limits.ts); the write tools refuse past the caps. Absent: no caps (the read tools' context). */
  readonly turn?: TurnBudget;
  /** The caps in force now; defaults to the saved settings. */
  caps?(): SupervisorCaps;
  /** Test seam: overrides for the clone job's dependencies (github/clone.ts). */
  readonly cloneDeps?: Partial<CloneDeps>;
}

export type SupervisorToolBuilder = (ctx: SupervisorToolContext) => OrchestratorToolDef[];

/** Append T4's and T5's builders here. */
export const TOOL_BUILDERS: SupervisorToolBuilder[] = [readTools, writeTools, cardTools, prodwatchTools];

export function supervisorTools(ctx: SupervisorToolContext): OrchestratorToolDef[] {
  return TOOL_BUILDERS.flatMap((build) => build(ctx));
}
