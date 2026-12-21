import type { Fleet } from '../fleet.ts';
import { config } from '../config.ts';
import { promptAgent } from '../herdr/client.ts';
import { spendWatch } from '../cloud/spend.ts';
import { workerBoxCards } from '../cloud/session.ts';
import { biggestRegenerable } from './disk.ts';
import { LoadGuard } from './load-guard.ts';
import { LocalSlotQueue, defaultLimit } from './slots.ts';
import { limitStore, queueStore } from './slots-store.ts';
import { RUNNER_TOKEN, BOX_TOKEN, HARNESS_TOKEN, PARENT_TOKEN, REQUEST_TOKEN, ROLE_TOKEN, IDEAS_ROLE, IDEA_TOKEN, ideasWorkspaceIds } from '../herdr/model.ts';
import { classifyAgents, type SlotTracker } from './slot-count.ts';
import { readInstaboxPrefs } from '../cloud/prefs.ts';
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
  prompt: async (paneId, text) => void (await promptAgent(paneId, text, { confirmMs: 0 })), // a sweep over many panes: no 30 s proof each
  agents: () => (fleetRef?.snapshot?.agents ?? []).map((a) => ({ paneId: a.pane_id, name: a.name || a.agent, status: a.agent_status, cwd: a.cwd })),
  regenerable: (cwds) => biggestRegenerable(cwds, config.dataDir),
  emit: (ev) => void fleetRef?.emit('event', ev),
  settings: settingsReader(),
  now: Date.now,
  mono: () => performance.now(),
  procs: liveProcs,
  extraCards: (now) => {
    const c = spendWatch.card(now);
    return [...(c ? [c] : []), ...workerBoxCards()];
  },
  store: toldStore(),
  slots: () => localSlots.snapshot(),
});

/** Local agents now: every herdr agent that is not a cloud mirror pane (Workspace agents run in-process, so herdr has none). */
const slotTracker: SlotTracker = new Map();

/** Local agents now: every herdr agent that is not a cloud mirror pane (Workspace agents run in-process, so herdr has none), each marked counted or released (slot-count.ts). */
export function localAgents(now = Date.now()) {
  const snap = fleetRef?.snapshot;
  if (!snap) return [];
  const tokens = new Map(snap.panes.map((p) => [p.pane_id, p.tokens ?? {}]));
  const ideasWs = ideasWorkspaceIds(snap);
  const inputs = snap.agents
    .filter((a) => {
      const t = tokens.get(a.pane_id) ?? {};
      return !(t[RUNNER_TOKEN] === 'cloud' && t[BOX_TOKEN]);
    })
    .map((a) => {
      const t = { ...(tokens.get(a.pane_id) ?? {}), ...(a.tokens ?? {}) };
      const mine = !!(t[HARNESS_TOKEN] || t[PARENT_TOKEN] || t[REQUEST_TOKEN]);
      const ideas = ideasWs.has(a.workspace_id) || t[ROLE_TOKEN] === IDEAS_ROLE || !!t[IDEA_TOKEN];
      return { paneId: a.pane_id, name: a.name || a.agent, workspaceId: a.workspace_id, source: mine ? ('shephrd' as const) : ('seen' as const), status: a.agent_status ?? 'unknown', ideas };
    });
  return classifyAgents(inputs, slotTracker, now);
}

export const userLimit = limitStore();
/** The hard local-agent limit and its persisted FIFO queue (slots.ts). */
export const localSlots: LocalSlotQueue = new LocalSlotQueue({
  agents: localAgents,
  limit: () => userLimit.read(),
  defaultLimit: () => defaultLimit(),
  held: () => loadGuard.queued,
  now: Date.now,
  cloudOn: () => readInstaboxPrefs().enabled,
  store: queueStore(),
  emit: () => void fleetRef?.emit('event', { type: 'load', load: loadGuard.snapshot() }),
});

export function startLoadGuard(fleet: Fleet) {
  fleetRef = fleet;
  loadGuard.start();
  localSlots.watch();
}
