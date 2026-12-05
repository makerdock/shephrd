import type { Fleet } from '../fleet.ts';
import type { OrchestratorToolDef } from '../workspace-agent/orchestrator-tools.ts';
import type { SupervisorMode } from '@shephrd/shared';
import { readTools } from './tools-read.ts';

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
}

export type SupervisorToolBuilder = (ctx: SupervisorToolContext) => OrchestratorToolDef[];

/** Append T4's and T5's builders here. */
export const TOOL_BUILDERS: SupervisorToolBuilder[] = [readTools];

export function supervisorTools(ctx: SupervisorToolContext): OrchestratorToolDef[] {
  return TOOL_BUILDERS.flatMap((build) => build(ctx));
}
