// The load guard (server/src/system/): how loaded this Mac is, and what Shephrd is doing about it.
// `GET /api/system/load` and the SSE `load` event carry a `SystemLoad`. docs/API.md "Load guard".

/** `ok` → `busy` → `overloaded`, with hysteresis (server/src/system/policy.ts). */
export type LoadLevel = 'ok' | 'busy' | 'overloaded';

/** macOS memory pressure (`kern.memorystatus_vm_pressure_level`): null when it could not be read. */
export type MemoryPressure = 'normal' | 'warn' | 'critical';

/** `ProcessInfo.thermalState` names. `pmset -g therm`'s CPU speed limit is mapped onto them when the app hasn't relayed one. */
export type ThermalState = 'nominal' | 'fair' | 'serious' | 'critical';

/** The thresholds the policy uses. Defaults suit an M-series laptop; override any of them in `<dataDir>/load-guard.json`. */
export interface LoadThresholds {
  /** 1-minute load average per core that makes the Mac `busy`, and the value it must fall under to leave it. */
  busyPerCore: number;
  busyExitPerCore: number;
  /** The same for `overloaded`. */
  overloadedPerCore: number;
  overloadedExitPerCore: number;
  /** Free disk under this is `overloaded` (builds write gigabytes; the server crashed on ENOSPC before). */
  diskCriticalBytes: number;
  /** Free disk under this raises the "Disk is almost full" card. */
  diskCardBytes: number;
  /** Consecutive samples over a higher level before the Mac moves up to it (1 = at once). */
  riseSamples: number;
  /** Consecutive samples under a level's exit threshold before the Mac moves down. */
  calmSamples: number;
  /** An agent pane whose builds, tests and simulators use at least this much CPU (%, 100 = one core) is paused. */
  pauseMinCpu: number;
  /** At most this many agents are paused at once (the heaviest first); the rest are told to go lighter. */
  maxPaused: number;
  /** Booted iOS simulators allowed before the hygiene card. */
  maxSimulators: number;
  /** A process group with no live agent pane must have run at least this long (seconds) to count as orphaned work. */
  orphanMinAgeSec: number;
  /** …and use at least this much CPU (%, summed over its heavy processes). */
  orphanMinCpu: number;
}

/** Heavy processes (swift-frontend, xcodebuild, simulators, node test runs…) grouped by the herdr pane that started them. */
export interface PaneLoad {
  /** From the process's `HERDR_PANE_ID`; null for processes no agent pane owns (a simulator CoreSimulator launched). */
  paneId: string | null;
  /** The agent's name when the pane is a known agent ("claude-3"), else null. */
  agent: string | null;
  /** Summed `ps` %CPU of its heavy processes (100 = one core). */
  cpu: number;
  /** Summed resident memory, bytes. */
  rssBytes: number;
  /** Process name → count, e.g. `{"swift-frontend": 2, "node --test": 1}`. */
  processes: Record<string, number>;
}

/**
 * Heavy work no live agent can be asked to pause (system/orphans.ts): a process group of builds or test runs whose
 * `HERDR_PANE_ID` names no live pane (`pane-gone`), or that has no pane and was reparented to launchd (`launchd`), after
 * running `orphanMinAgeSec`. Shown on a `system:orphan:<pgid>` card; only the user's Stop signals it, never the guard.
 */
export interface OrphanProcess {
  /** The process group Stop sends SIGTERM to. */
  pgid: number;
  /** The group's topmost heavy process (its parent is outside the group) and that parent (1 = launchd). */
  pid: number;
  ppid: number;
  /** What it is: `node --test`, `swift-frontend`, `xcodebuild`… (the heaviest member's label). */
  label: string;
  /** The top process's command line (no environment), at most 200 characters. */
  command: string;
  /** Its working directory (`lsof`), null when unreadable. */
  cwd: string | null;
  /** How long the top process has run, seconds. */
  elapsedSec: number;
  /** Its `ps lstart`: Stop checks it again so a reused pid is never signalled. Null when unread. */
  startedAt: string | null;
  /** Summed %CPU and memory of the group's heavy processes. */
  cpu: number;
  rssBytes: number;
  /** Heavy processes in the group. */
  processes: number;
  /** The dead pane it came from, when it carried one. */
  paneId: string | null;
  why: 'pane-gone' | 'launchd';
}

/** `POST /api/system/orphans/stop {pgid}`: SIGTERM went to the group (or, when it is the server's own, the one pid). */
export interface OrphanStopResult {
  ok: boolean;
  pgid: number;
  /** `group`: `kill -TERM -<pgid>`; `process`: only the top pid. */
  signalled: 'group' | 'process' | null;
  error: string | null;
  load: SystemLoad;
}

/** A Session, Project or Worker launch held back while the Mac is overloaded (or everything is paused). */
export interface QueuedSpawn {
  id: string;
  /** `session` (`spawn_session`), `project` (the agent's `start_project`), `worker` (`spawn_worker`). */
  kind: 'session' | 'project' | 'worker';
  label: string;
  workspaceId: string | null;
  queuedAt: number;
}

export interface SystemLoad {
  level: LoadLevel;
  /** Why it is at this level, short: "load 4.0×/core", "disk 2.3 GB free", "thermal serious". Empty when `ok`. */
  reasons: string[];
  at: number;
  /** When the level last changed. */
  since: number;
  cpu: { load1: number; load5: number; cores: number; perCore: number };
  memory: MemoryPressure | null;
  thermal: { state: ThermalState | null; source: 'app' | 'pmset' | null; speedLimit: number | null };
  disk: { path: string; freeBytes: number; totalBytes: number };
  /** Panes with heavy processes, heaviest first. */
  panes: PaneLoad[];
  simulators: {
    booted: number;
    /** `/tmp/shephrd-sim.lock` exists (an agent holds the one-simulator lock). */
    lockHeld: boolean;
    /** The lock's `owner` file, when it has one. */
    lockOwner: string | null;
  };
  /** Orphaned heavy work (no live pane to message), heaviest first. Each also has a `system:orphan:<pgid>` card. */
  orphans: OrphanProcess[];
  /** Panes Shephrd asked to pause heavy work; a resume goes to each when the level drops. */
  paused: string[];
  /** Pause all is on: every agent was asked to pause, and new spawns queue until Resume all. */
  manualPause: boolean;
  /** Spawns waiting for the load to drop, oldest first. */
  queue: QueuedSpawn[];
  /** The hard local-agent limit, its running agents and its queue. */
  slots: LocalSlots;
  /** Report-only warnings (simulator hygiene, low disk), also shown as Needs-you cards. */
  warnings: string[];
  thresholds: LoadThresholds;
}

/** `POST /api/system/load/pause-all` and `/resume-all`. */
export interface LoadActionResult {
  /** Panes the message went to. */
  sent: string[];
  load: SystemLoad;
}

/** `spawn_session` / `start_project` while the Mac is overloaded: nothing started yet, it starts when load drops. */
export interface QueuedSpawnResult {
  queued: true;
  id: string;
  position: number;
  reason: string;
}

/** A local launch held back by the hard local-agent limit (`LocalSlots`), oldest first. */
export interface SlotQueueItem {
  id: string;
  /** `session` (`spawn_session`), `project` (`start_project`), `worker` (`spawn_worker`). */
  kind: 'session' | 'project' | 'worker';
  label: string;
  workspaceId: string | null;
  queuedAt: number;
  /** 1 = next to start. */
  position: number;
  reason: string;
  /** Whether "Move to cloud" works for it: a Session or Project, with Instabox on. */
  canMoveToCloud: boolean;
  /** The user (or the agent) asked for `runner: 'local'`: it stays local and queued. */
  explicitLocal: boolean;
  /** Pinned to this machine on purpose (`explicitLocal`): why, as the fixed code and its text. Never moved to a box without `override`. */
  localOnly?: { code: string; reason: string };
  /** A pinned item the user may still send to a box: `POST /system/slots/move-to-cloud` with `override: true` (the apps confirm first). */
  canOverrideToCloud?: boolean;
  /** A move to the cloud is running for it: not movable or cancellable until it ends (it goes, or comes back). */
  moving?: boolean;
}

/** One local agent process that holds a slot (Shephrd started it, or herdr shows it). */
export interface SlotAgent {
  paneId: string;
  name: string;
  workspaceId: string;
  /** `shephrd`: Shephrd stamped it (Session, Project, Worker, idea agent); `seen`: a tab or agent started outside Shephrd. */
  source: 'shephrd' | 'seen';
  /** herdr's `agent_status`. Absent from an older server. */
  status?: string;
  /** Whether it takes a slot: false once it has been done, idle or (Ideas) not working past its grace period. Absent: counted. */
  counted?: boolean;
  /** Why it no longer takes a slot, e.g. `released (blocked > 30 min)`. The pane stays open: this is counting only. */
  released?: string;
  /** One of the Ideas pipeline's planning panes. */
  ideas?: boolean;
}

/** The hard local-agent limit (Settings → "Local agents at once"): `GET /api/system/slots`, also `SystemLoad.slots`. */
export interface LocalSlots {
  /** The limit in force: the user's, else `defaultLimit`. */
  limit: number;
  /** min(cores − 1, memory ÷ 1.2 GB), at least 1. */
  defaultLimit: number;
  /** The user set `limit` themselves. */
  custom: boolean;
  /** Slots taken: counted agents (`agents[].counted !== false`) plus launches just started that herdr doesn't show yet. */
  used: number;
  agents: SlotAgent[];
  queue: SlotQueueItem[];
}

/** `POST /api/system/slots/cancel` / `move-to-cloud`: the queue after the action. */
export interface SlotActionResult {
  ok: boolean;
  error: string | null;
  /** `move-to-cloud`: the move was claimed and runs in the background; its outcome arrives as a `[report]`. */
  accepted?: boolean;
  /** `move-to-cloud`: the queue id that is moving. */
  id?: string;
  slots: LocalSlots;
}

/** A local launch queued by the hard limit: `spawn_session`, `start_project`, `spawn_worker` return this instead of starting. */
export interface SlotQueuedResult extends QueuedSpawnResult {
  limit: number;
  used: number;
}
