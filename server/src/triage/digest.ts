import type { AgentStatus, Orchestrator, PlannerTally, SpawnTally } from '@shephrd/shared';

/**
 * The digest of one Orchestrator that a Status check classifies: the hard facts herdr shows
 * (`DigestFacts`), and the compact state object handed to Laya (`layaState`).
 */

/** A Fleet run needs this long without movement before it can be Stalled. */
export const STALL_MS = 30 * 60_000;

/** The Lead agent's last message is cut to this many characters; Laya truncates the state at 512 tokens anyway. */
const MAX_MESSAGE_CHARS = 1200;

export interface DigestFacts {
  orchestratorId: string;
  workspaceId: string;
  /** Raw herdr tab label ('' for herdr's numeric default labels is not applied here). */
  label: string;
  name: string;
  leadKind: string;
  leadStatus: AgentStatus;
  /** Statuses of the Co-located agents, leftmost first. */
  colocated: AgentStatus[];
  /** Includes the Lead agent's Planner declaration (`inProcess`), so a Workflow planning run with no panes is still active. */
  planners: PlannerTally;
  tasks: SpawnTally;
  /** From `Orchestrator.needsYou`: the Lead agent or a Spawned agent is blocked. */
  needsYou: boolean;
  /** A terminal fleet tag at the start of the label: `[done 9/9]`, `[done]`, `[failed 2/9]`. */
  terminalTag: string | null;
  /** Any other fleet tag at the start of the label: `[w3/4 dispatch 8/10]`, `[sync 9/12]`, `[review]`. */
  runTag: string | null;
  /** Some Lead, Co-located or Spawned agent is working right now. */
  anyWorking: boolean;
  /** ms since the Orchestrator last moved (status change or transcript write). */
  quietMs: number;
  /** The Lead agent's last message: its last transcript reply, or the tail of its pane. */
  lastMessage: string | null;
}

const TAG = /^\s*(\[[^\]]*\])/;
const TERMINAL = /^\[\s*(done|failed)\b/i;

/** Split a tab label's leading fleet tag into terminal (`[done …]`, `[failed …]`) or running. */
export function fleetTag(label: string): { terminal: string | null; running: string | null } {
  const tag = TAG.exec(label)?.[1] ?? null;
  if (!tag) return { terminal: null, running: null };
  return TERMINAL.test(tag) ? { terminal: tag, running: null } : { terminal: null, running: tag };
}

/** A Fleet run is active while the label carries a non-terminal fleet tag or any Spawned agent is alive. */
export function hasActiveRun(f: DigestFacts): boolean {
  return !f.terminalTag && (!!f.runTag || f.planners.total + f.tasks.total > 0);
}

/** `quietMs`: how long since the Orchestrator last moved. */
export function digestFacts(o: Orchestrator, label: string, lastMessage: string | null, quietMs: number): DigestFacts {
  const { terminal, running } = fleetTag(label);
  const lead = o.agents[0]!;
  const message = lastMessage?.replace(/\s+\n/g, '\n').trim() || null;
  return {
    orchestratorId: o.id,
    workspaceId: o.workspaceId,
    label: label.trim(),
    name: o.name,
    leadKind: lead.kind,
    leadStatus: lead.status,
    colocated: o.agents.slice(1).map((a) => a.status),
    planners: o.spawnCount.planners,
    tasks: o.spawnCount.tasks,
    needsYou: o.needsYou,
    terminalTag: terminal,
    runTag: running,
    anyWorking: o.agents.some((a) => a.status === 'working') || o.spawnCount.planners.working + o.spawnCount.tasks.working > 0,
    quietMs: Math.max(0, quietMs),
    lastMessage: message && message.length > MAX_MESSAGE_CHARS ? `…${message.slice(-MAX_MESSAGE_CHARS)}` : message,
  };
}

export function duration(ms: number): string {
  const m = Math.floor(ms / 60_000);
  if (m < 1) return 'under a minute';
  if (m < 120) return `${m} min`;
  const h = Math.floor(m / 60);
  if (h < 48) return `${h} hours`;
  return `${Math.floor(h / 24)} days`;
}

const STATUS_WORDS: Record<AgentStatus, string> = {
  working: 'working',
  blocked: 'BLOCKED waiting for input',
  idle: 'idle',
  done: 'idle',
  unknown: 'unknown',
  dead: 'DEAD (its agent process exited)',
};

function tally(t: SpawnTally & { inProcess?: number }, role: string): string | null {
  if (t.total === 0) return null;
  // In-process planners (Planner declaration) have no status, so they are neither working nor idle.
  const inProcess = t.inProcess ?? 0;
  const idle = t.total - t.working - t.blocked - inProcess;
  const parts = [
    t.working && `${t.working} working`,
    t.blocked && `${t.blocked} BLOCKED`,
    idle && `${idle} idle`,
    inProcess && `${inProcess} running in-process`,
  ].filter(Boolean);
  return `${t.total} ${role} agent${t.total === 1 ? '' : 's'}: ${parts.join(', ')}`;
}

/**
 * The state object Laya reads. Facts first and the Lead agent's last message last, so Laya's
 * 512-token truncation drops the message's start rather than the facts.
 */
export function layaState(f: DigestFacts): Record<string, string> {
  const spawned = [tally(f.planners, 'planner'), tally(f.tasks, 'task')].filter(Boolean).join('; ');
  const state: Record<string, string> = {
    tab_label: f.label || f.name,
    lead_agent: `${f.leadKind}, ${STATUS_WORDS[f.leadStatus]}`,
  };
  if (f.colocated.length) state.other_agents = f.colocated.map((s) => STATUS_WORDS[s]).join(', ');
  state.spawned_agents = spawned || 'none';
  state.fleet_run = f.terminalTag ? `finished ${f.terminalTag}` : f.runTag ? `active ${f.runTag}` : spawned ? 'active' : 'none';
  state.last_activity = `${duration(f.quietMs)} ago`;
  state.last_message = f.lastMessage ?? '(none)';
  return state;
}
