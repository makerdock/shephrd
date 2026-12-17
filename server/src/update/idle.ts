/**
 * The idle gate (docs/API.md "Updates"): is anything actively happening? The server only updates itself, restarts or
 * runs housekeeping when this says nothing is. It reads the signals the rest of the server already keeps (herdr's agent
 * statuses, the Workspace agents' turn queues, the routine run log, open calls, the load guard) and invents no notion of
 * busy of its own. What it can't see counts as busy.
 */

export interface IdleSignals {
  /** False until herdr has been read: an unseen fleet is not an idle one. */
  fleetKnown: () => boolean;
  /** Every herdr agent (local and cloud mirror panes): Sessions, Projects, Workers. */
  agents: () => { name: string; status: string }[];
  /** The in-process Workspace agents. */
  workspaceAgents: () => { workspaceId: string; status: string; queued: number; approval: boolean; /** A harness/model switch waits for a turn boundary (`config.phase === 'switching'`, #532). */ switching?: boolean }[];
  /** Cloud Session mirror panes whose link isn't attached (reconnecting, paused, detached, deleted): the box can still be working, unseen by herdr. */
  cloudLinks: () => { paneId: string; state: string }[];
  /** Routine and reminder runs still `fired` in the scheduler run log. */
  runsInFlight: () => number;
  /** What the Workspace agents' tools accepted and have not finished: Session starts, messages, reopens, closes (workspace-agent/background-work.ts). */
  backgroundWork?: () => number;
  /** Voice calls not ended. */
  openCalls: () => number;
  load: () => { level: string; queued: number; manualPause: boolean };
}

/** Why the server is busy right now; empty means nothing is happening. */
export function busyReasons(s: IdleSignals): string[] {
  const why: string[] = [];
  if (!s.fleetKnown()) return ["herdr hasn't been read yet, so the agents can't be seen"];
  const working = s.agents().filter((a) => a.status === 'working' || a.status === 'blocked');
  if (working.length) why.push(`${working.length} agent${working.length === 1 ? '' : 's'} working or waiting (${working.slice(0, 3).map((a) => a.name).join(', ')})`);
  for (const w of s.workspaceAgents()) {
    if (w.switching) why.push(`the Workspace agent of ${w.workspaceId} is switching its harness or model`);
    if (w.status === 'working' || w.status === 'starting' || w.status === 'waiting') why.push(`the Workspace agent of ${w.workspaceId} is ${w.status}`);
    else if (w.queued > 0) why.push(`${w.queued} queued turn${w.queued === 1 ? '' : 's'} for the Workspace agent of ${w.workspaceId}`);
    else if (w.approval) why.push(`the Workspace agent of ${w.workspaceId} waits for an approval`);
  }
  const links = s.cloudLinks();
  if (links.length) why.push(`${links.length} cloud Session${links.length === 1 ? '' : 's'} not attached to ${links.length === 1 ? 'its' : 'their'} box (${links.slice(0, 3).map((l) => l.state).join(', ')})`);
  const runs = s.runsInFlight();
  if (runs > 0) why.push(`${runs} routine run${runs === 1 ? '' : 's'} in flight`);
  const work = s.backgroundWork?.() ?? 0;
  if (work > 0) why.push(`${work} Session start${work === 1 ? '' : 's'}, message${work === 1 ? '' : 's'} or close${work === 1 ? '' : 's'} in progress`);
  const calls = s.openCalls();
  if (calls > 0) why.push(`${calls} live call${calls === 1 ? '' : 's'}`);
  const load = s.load();
  if (load.level !== 'ok') why.push(`the Mac is ${load.level}`);
  if (load.queued > 0) why.push(`${load.queued} launch${load.queued === 1 ? '' : 'es'} queued`);
  if (load.manualPause) why.push('the user paused all agents');
  return why;
}

export interface IdleDeps {
  signals: IdleSignals;
  now: () => number;
  /** How long nothing may have happened before the gate opens. */
  quietMs: number;
}

/** `busy()` is the instant answer (use it right before an irreversible step); `check()` also needs a quiet stretch. */
export class IdleGate {
  private readonly deps: IdleDeps;
  private quietSince: number | null = null;

  constructor(deps: IdleDeps) {
    this.deps = deps;
  }

  busy(): string[] {
    return busyReasons(this.deps.signals);
  }

  /** Samples the signals: idle only when nothing has been happening for `quietMs` (needs a sample every so often). */
  check(): { idle: boolean; reasons: string[] } {
    const reasons = this.busy();
    const now = this.deps.now();
    if (reasons.length) {
      this.quietSince = null;
      return { idle: false, reasons };
    }
    this.quietSince ??= now;
    const left = this.quietSince + this.deps.quietMs - now;
    if (left > 0) return { idle: false, reasons: [`quiet for only ${Math.round((now - this.quietSince) / 1000)} s so far`] };
    return { idle: true, reasons: [] };
  }
}
