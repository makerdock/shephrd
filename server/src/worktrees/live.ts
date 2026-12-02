import type { Fleet } from '../fleet.ts';
import { getSnapshot } from '../herdr/client.ts';
import { closedWorktree } from '../workspace-agent/archive.ts';
import { WorktreeSweep, readMergedPr, readProcesses, readSizes } from './sweep.ts';

/** The one live sweep. Importing starts nothing: `startWorktreeSweep(fleet)` (index.ts) gives it the fleet and starts it. */
let fleetRef: Fleet | null = null;

export const worktreeSweep = new WorktreeSweep({
  paneCwds: async () => (await getSnapshot()).panes.map((p) => p.cwd),
  processes: readProcesses,
  closed: closedWorktree,
  mergedPr: readMergedPr,
  roots: () => (fleetRef?.state.workspaces ?? []).flatMap((w) => (w.root ? [w.root] : [])),
  size: readSizes,
  now: Date.now,
});

export function startWorktreeSweep(fleet: Fleet) {
  fleetRef = fleet;
  worktreeSweep.start();
}
