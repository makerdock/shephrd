import type { Workspace } from '@shephrd/shared';

/**
 * `Workspace.lastActivityAt` (ms): the newest sign of life in a Workspace. The Mac archives a Workspace by itself only
 * once this is 3 days old (`mac/.../Store/WorkspaceArchive.swift`). Never the creation time of anything.
 *
 * Signals: an agent turn (any Orchestrator, its agents and Workers), the Workspace agent's last turn or message, a
 * Session started or ended (cloud boxes included: they are Session rows), a Session closed, and a PR read as merged.
 * `mergedAt` looks a PR url up (`store/merged-prs.ts`). 0 when there is no signal at all.
 */
export function workspaceActivityAt(ws: Workspace, mergedAt: (url: string) => number | null): number {
  let at = ws.workspaceAgent?.lastActivityAt ?? 0;
  const see = (t: number | null | undefined) => {
    if (typeof t === 'number' && Number.isFinite(t) && t > at) at = t;
  };
  for (const o of ws.orchestrators ?? []) {
    see(o.lastActivityAt);
    for (const a of o.agents ?? []) see(a.lastActivityAt);
  }
  for (const c of ws.closedSessions ?? []) see(c.closedAt);
  for (const row of ws.agentSessions ?? []) {
    see(row.startedAt);
    see(row.endedAt);
    for (const pr of row.prs) see(mergedAt(pr.url));
  }
  return at;
}
