import type { AgentLevel, Orchestrator, Workspace } from '@shephrd/shared';
import type { Fleet } from '../fleet.ts';

/**
 * Who a calling agent is in the hierarchy and what it may reach. Supervisors call Shephrd's MCP tools from inside a
 * herdr pane and name that pane (`X-Shephrd-Pane`, from `$HERDR_PANE_ID`); everything else is derived from the live
 * snapshot, never from what the caller claims.
 *
 * - Workspace agent: every Project in its Workspace, and every Project's Workers.
 * - Project agent: its own Project and its Workers.
 * - Worker: its own pane only (it may still report progress through its Project).
 */

export interface Caller {
  paneId: string;
  level: AgentLevel;
  workspace: Workspace;
  /** The Orchestrator the caller leads (Workspace or Project agent) or works for (Worker). */
  orchestrator: Orchestrator;
}

export class ScopeError extends Error {
  status: number;
  constructor(status: number, message: string) {
    super(message);
    this.status = status;
  }
}

/** The 403 for a pane no Orchestrator claims: what was checked, and what to do next. */
export function unknownPaneMessage(paneId: string): string {
  return `Shephrd could not recognise pane ${paneId}, so nothing was recorded. Checked in herdr's live panes: it is not the Lead pane of a Project or Workspace agent, not a Worker of one, and (for /mcp/report) has no shephrd_idea_job / shephrd_idea stamp for an idea folder Shephrd knows. To fix: send X-Shephrd-Pane as your own $HERDR_PANE_ID (not a pane id you copied), from the pane Shephrd started for you, and check that pane still exists in herdr. An Ideas pane does not need to report: Shephrd reads its files. Pane ${paneId} is not a known agent in herdr.`;
}

export function resolveCaller(fleet: Fleet, paneId: string | undefined): Caller {
  if (!paneId) throw new ScopeError(400, 'X-Shephrd-Pane header is required (the caller’s $HERDR_PANE_ID)');
  const orchestrator = fleet.orchestratorOf(paneId);
  if (!orchestrator) throw new ScopeError(403, unknownPaneMessage(paneId));
  const workspace = fleet.workspaceOf(orchestrator);
  if (!workspace) throw new ScopeError(403, `pane ${paneId} is not in a primary Workspace`);
  const isMember = orchestrator.agents.some((a) => a.paneId === paneId);
  const level: AgentLevel = !isMember ? 'worker' : orchestrator.level;
  return { paneId, level, workspace, orchestrator };
}

/** The Orchestrators a caller may message and read. */
export function orchestratorsInScope(c: Caller): Orchestrator[] {
  if (c.level === 'workspace') return c.workspace.orchestrators;
  return [c.orchestrator];
}

/** Whether a caller may read a pane: any member or Worker of an Orchestrator in scope. */
export function canRead(fleet: Fleet, c: Caller, paneId: string): boolean {
  if (paneId === c.paneId) return true;
  if (c.level === 'worker') return false;
  const target = fleet.orchestratorOf(paneId);
  return !!target && orchestratorsInScope(c).some((o) => o.id === target.id);
}

/** Find an Orchestrator in scope by tab id, Lead pane id, or name (case-insensitive). */
export function findInScope(c: Caller, ref: string): Orchestrator | undefined {
  const needle = ref.trim().toLowerCase().replace(/^[@#]/, '');
  return orchestratorsInScope(c).find(
    (o) => o.id === ref || o.leadPaneId === ref || o.name.toLowerCase() === needle || o.agents.some((a) => a.handle.toLowerCase() === needle),
  );
}

/** A compact, model-friendly view of the caller's scope for the `hierarchy` tool. */
export function describeScope(c: Caller) {
  return {
    you: { paneId: c.paneId, level: c.level, orchestrator: c.orchestrator.id, workspace: c.workspace.name },
    workspace: { id: c.workspace.id, name: c.workspace.name, root: c.workspace.root, workspaceAgent: c.workspace.workspaceAgentId },
    projects: orchestratorsInScope(c).map((o) => ({
      id: o.id,
      name: o.name,
      level: o.level,
      leadPaneId: o.leadPaneId,
      leadKind: o.agents[0]?.kind ?? null,
      status: o.status,
      needsYou: o.needsYou,
      verdict: o.verdict?.verdict ?? null,
      plan: o.plan
        ? {
            title: o.plan.title,
            status: o.plan.status,
            branch: o.plan.branch,
            prd: o.plan.prd,
            todos: o.plan.waves.flatMap((w) => w.todos).length,
            merged: o.plan.waves.flatMap((w) => w.todos).filter((t) => t.status === 'merged').length,
          }
        : null,
      agents: o.agents.map((a) => ({ paneId: a.paneId, handle: a.handle, kind: a.kind, status: a.status, topic: a.topic })),
      workers: o.spawned.map((w) => ({ paneId: w.paneId, kind: w.kind, role: w.role, status: w.status, topic: w.topic })),
    })),
  };
}
