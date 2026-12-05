import type { Fleet } from '../fleet.ts';
import { config } from '../config.ts';
import { promptAgent } from '../herdr/client.ts';
import { spendWatch } from '../cloud/spend.ts';
import { biggestRegenerable } from './disk.ts';
import { LoadGuard } from './load-guard.ts';
import { toldStore } from './told-store.ts';
import { liveProcs } from './orphans.ts';
import { settingsReader } from './policy.ts';
import { readThermal, sampleSystem } from './sample.ts';

/**
 * The one live `LoadGuard`, over the real Mac and herdr. Importing it starts nothing: `startLoadGuard(fleet)` (index.ts)
 * gives it the fleet (agents, events) and starts sampling. Until then `admit()` starts everything at once.
 */
let fleetRef: Fleet | null = null;

export const loadGuard = new LoadGuard({
  sample: () => sampleSystem(config.dataDir),
  thermal: readThermal,
  // Not `promptPane`: a cloud Session doesn't load this Mac, so a notice to its mirror pane is refused, never sent on.
  prompt: promptAgent,
  agents: () => (fleetRef?.snapshot?.agents ?? []).map((a) => ({ paneId: a.pane_id, name: a.name || a.agent, status: a.agent_status, cwd: a.cwd })),
  regenerable: (cwds) => biggestRegenerable(cwds, config.dataDir),
  emit: (ev) => void fleetRef?.emit('event', ev),
  settings: settingsReader(),
  now: Date.now,
  mono: () => performance.now(),
  procs: liveProcs,
  extraCards: (now) => {
    const c = spendWatch.card(now);
    return c ? [c] : [];
  },
  store: toldStore(),
});

export function startLoadGuard(fleet: Fleet) {
  fleetRef = fleet;
  loadGuard.start();
}
