import path from 'node:path';
import { config } from '../config.ts';
import { recordAction } from '../audit.ts';
import type { Fleet } from '../fleet.ts';
import { loadGuard } from '../system/live.ts';
import { db } from '../store/db.ts';
import type { Calls } from '../calls/calls.ts';
import type { WorkspaceAgents } from '../workspace-agent/agent.ts';
import { workCount } from '../workspace-agent/background-work.ts';
import { AutoUpdater } from './auto.ts';
import { cleanup, liveCleanCtx, loadAutoSettings, updateHerdr } from './housekeeping.ts';
import { IdleGate, type IdleSignals } from './idle.ts';
import { updates } from './service.ts';

/**
 * The live idle gate and self-update timer. Importing starts nothing: `startAutoUpdate(fleet)` (index.ts) does. The
 * Workspace agents and the calls are made by the workspace-agent routes, which fill `idleSources` when they do.
 */

export const idleSources: { agents: WorkspaceAgents | null; calls: Calls | null } = { agents: null, calls: null };

let fleetRef: Fleet | null = null;

const signals: IdleSignals = {
  fleetKnown: () => !!fleetRef?.snapshot && fleetRef.state.herdrConnected && !!idleSources.agents,
  agents: () => (fleetRef?.snapshot?.agents ?? []).map((a) => ({ name: a.name || a.agent, status: a.agent_status })),
  workspaceAgents: () => (idleSources.agents?.all() ?? []).map((a) => ({ workspaceId: a.state.workspaceId, status: a.state.status, queued: a.state.queued, approval: !!a.state.approval, switching: a.state.config?.phase === 'switching' })),
  cloudLinks: () => {
    const link = fleetRef?.cloudLink;
    if (!link) return [];
    return (fleetRef?.snapshot?.panes ?? []).flatMap((p) => {
      const l = link(p.pane_id);
      return l ? [{ paneId: p.pane_id, state: l.state }] : [];
    });
  },
  runsInFlight: () => Number((db.prepare(`SELECT COUNT(*) AS n FROM scheduler_runs WHERE status = 'fired'`).get() as { n: number }).n),
  backgroundWork: workCount,
  openCalls: () => idleSources.calls?.openCount() ?? 0,
  load: () => {
    const l = loadGuard.snapshot();
    return { level: l.level, queued: l.queue.length, manualPause: l.manualPause };
  },
};

export const idleGate = new IdleGate({ signals, now: Date.now, quietMs: loadAutoSettings().quietSec * 1000 });

export const autoUpdater = new AutoUpdater({
  updates,
  gate: idleGate,
  settings: loadAutoSettings,
  cleanCtx: (s) => liveCleanCtx(s),
  herdr: updateHerdr,
  clean: cleanup,
  audit: (what, outcome, detail) => void recordAction({ who: 'updater', what, target: 'server', outcome, detail }).catch(() => {}),
  log: (line) => console.log(line),
  notify: (text) => {
    const ws = fleetRef?.state.workspaces[0];
    if (!ws || !idleSources.agents) return false;
    idleSources.agents.get(ws.id).report(text);
    return true;
  },
  stateFile: path.join(config.dataDir, 'update', 'auto.json'),
  now: Date.now,
});

export function startAutoUpdate(fleet: Fleet) {
  fleetRef = fleet;
  // The notice of the last update goes to the Workspace agent once the fleet is read.
  const notice = setInterval(() => {
    if (fleetRef?.state.workspaces.length && idleSources.agents) {
      autoUpdater.deliverNotice();
      clearInterval(notice);
    }
  }, 15_000);
  notice.unref();
  const every = () => Math.max(1, loadAutoSettings().intervalMin) * 60_000;
  const loop = () => {
    void autoUpdater.tick().finally(() => setTimeout(loop, every()).unref());
  };
  setTimeout(loop, 2 * 60_000).unref();
}
