import type { Caller } from './scope.ts';
import { ScopeError } from './scope.ts';

/**
 * Relay Phase 1: a cloud Session (an agent on an Instabox box) never starts another agent. It finishes its step and
 * reports what should happen next; the Workspace agent starts the next Session. One text, shared by the routes
 * (`http/mcp-routes.ts`), the box's PreToolUse hook (`cloud/relay-hook.ts`) and the launch deny list.
 */
export const RELAY_REFUSAL = "Cloud Sessions don't start other agents. Finish your step and call report_to_workspace with what should happen next.";

/** A caller whose pane belongs to a Session that runs on an Instabox box (Lead of a cloud Session, or its Worker). The Workspace agent is never one. */
export function isCloudSessionCaller(c: Caller): boolean {
  return c.level !== 'workspace' && !!c.orchestrator.session?.cloud;
}

/** 403 for a cloud Session caller of `spawn_worker` / `start_project`. The Workspace agent and local Project agents pass. */
export function assertNotCloudSession(c: Caller): void {
  if (isCloudSessionCaller(c)) throw new ScopeError(403, RELAY_REFUSAL);
}
