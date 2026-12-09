import { Router } from 'express';
import type { SchedulerKind } from '@shephrd/shared';
import { listRuns, runsQuery, schedulerKind } from './scheduler-runs.ts';

export interface SchedulerRunsDeps {
  /** Whether the Workspace exists. */
  hasWorkspace: (workspaceId: string) => boolean;
  /** The Workspace an item belongs to; null when there is no such reminder or routine. */
  itemWorkspace: (kind: SchedulerKind, itemId: string) => string | null;
}

/**
 * `GET /workspaces/:id/scheduler/:kind/:itemId/runs?limit=&before=`: a reminder's or routine's run log, newest first,
 * paged by `before` (a page's `nextBefore`). A finished or cancelled item keeps its log. 404 for an unknown Workspace or
 * an item that is not in it, 400 for a bad kind or query. Read-only; also on the phone's LAN allowlist.
 */
export function schedulerRunsRouter(deps: SchedulerRunsDeps): Router {
  const r = Router();
  r.get('/workspaces/:id/scheduler/:kind/:itemId/runs', (req, res) => {
    const workspaceId = String(req.params.id);
    if (!deps.hasWorkspace(workspaceId)) return void res.status(404).json({ error: 'Workspace not found' });
    const kind = schedulerKind.safeParse(req.params.kind);
    if (!kind.success) return void res.status(400).json({ error: 'kind must be "reminder" or "routine"' });
    const query = runsQuery.safeParse(req.query);
    if (!query.success) return void res.status(400).json({ error: 'limit must be 1-50 and before a positive run id' });
    const itemId = String(req.params.itemId);
    if (deps.itemWorkspace(kind.data, itemId) !== workspaceId) return void res.status(404).json({ error: `No ${kind.data} ${itemId} in this Workspace` });
    res.json(listRuns(kind.data, itemId, query.data));
  });
  return r;
}
