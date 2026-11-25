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

/** A Session or Project launch held back while the Mac is overloaded (or everything is paused). */
export interface QueuedSpawn {
  id: string;
  /** `session` (`spawn_session`), `project` (the agent's `start_project`). */
  kind: 'session' | 'project';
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
  /** Panes Shephrd asked to pause heavy work; a resume goes to each when the level drops. */
  paused: string[];
  /** Pause all is on: every agent was asked to pause, and new spawns queue until Resume all. */
  manualPause: boolean;
  /** Spawns waiting for the load to drop, oldest first. */
  queue: QueuedSpawn[];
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
