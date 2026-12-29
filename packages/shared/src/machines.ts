/**
 * The Machines page (`GET /api/machines`, server/src/machines/): every machine this server knows about, read-only, in one
 * list. A machine is where Sessions run (this server, a cloud box, a NoMac Mac) or what reaches the server (a paired
 * phone or Mac). Each source is read on request and fails soft: one that can't be read leaves its machines out and adds a
 * line to `MachineList.notes`, never failing the route.
 */

/**
 * - `server`: the Shephrd server answering (this Mac or a remote box). Always first, always present.
 * - `device`: a paired phone (`phone` scope) or a Mac driving this server (`full` scope).
 * - `box`: a cloud box Shephrd made on the Instabox account.
 * - `nomac`: the NoMac cloud Mac the `nomac` CLI on this server can start; absent when the CLI isn't installed.
 * - `ssh`: reserved for saved SSH machines; never produced today.
 */
export type MachineKind = 'server' | 'device' | 'box' | 'nomac' | 'ssh';

/**
 * One word for the row's dot:
 * - `ok`: usable. `busy` / `overloaded`: the server's load level (system/ load guard).
 * - `paused`: a paused or stopped box, or the server with Pause all on.
 * - `needs-repair`: a device whose token lapsed (pair it again), or a CLI that isn't signed in.
 * - `unreachable`: couldn't be read or reached (herdr not connected, a box in an unknown state, a CLI error).
 */
export type MachineStatus = 'ok' | 'busy' | 'overloaded' | 'paused' | 'needs-repair' | 'unreachable';

/**
 * What the client may do to this machine; only actions whose route exists are listed.
 * - `revoke`: a device; `POST /api/lan/devices/:id/revoke` (Mac or full scope only, never the phone).
 * - `stop`: a running box (`POST /api/machines/boxes/:id/stop`) or the NoMac Mac this server started
 *   (`POST /api/machines/nomac/stop`).
 * - `resume`: a paused or stopped box (`POST /api/machines/boxes/:id/resume`).
 * - `delete`: a box (`DELETE /api/machines/boxes/:id`). Box actions are full scope only, never on the phone's allowlist.
 */
export type MachineAction = 'revoke' | 'stop' | 'resume' | 'delete';

/** Body of a box stop / delete. Without `force` the server refuses while the box holds uncommitted or unpushed work. */
export interface MachineActionRequest {
  force?: boolean;
}

/** A box action's answer: `200 {ok: true}`, or the refusal body below (`409` for unpushed work, `404` / `502` otherwise). */
export interface MachineActionRefusal {
  error: string;
  /** `unpushed`: the box has work that would be lost; send `force: true` after the user confirms. */
  reason: 'unpushed' | 'unreadable' | 'not-shephrd' | 'failed';
  /** What would be lost ("2 unpushed commits"), for `unpushed`. */
  lost?: string[];
}

/** Money, in USD. Always an estimate: Instabox reports spend per account per UTC day, not per box. */
export interface MachineCost {
  spentUsd?: number;
  perHourUsd?: number;
  capUsd?: number;
  estimated: true;
}

export interface MachineServerInfo {
  herdrConnected: boolean;
  /** The load guard's level and its CPU / memory / disk reading (`SystemLoad`, abridged). */
  load: { level: 'ok' | 'busy' | 'overloaded'; perCore: number; cores: number; manualPause: boolean };
  disk: { freeBytes: number; totalBytes: number };
  /** `normal`, `warn` or `critical` (macOS memory pressure); null when unread. */
  memory: 'normal' | 'warn' | 'critical' | null;
}

export interface MachineDeviceInfo {
  scope: 'phone' | 'full';
  /** Epoch ms; null before its first request. */
  lastSeenAt: number | null;
  /** When it would lapse if unused (slid forward on every use). */
  expiresAt: number;
  /** The server's verdict, by its own clock: unused for 90 days. Clients show this, not `expiresAt` against theirs. Absent from an older server. */
  lapsed?: boolean;
}

export interface MachineBoxInfo {
  /** The provider's state: `creating`, `running`, `paused`, `stopped`, `unknown`. */
  state: string;
  /** The Session (Orchestrator id) whose tab runs in this box; null for a Worker's box or an orphan. */
  ownerSessionId: string | null;
  /** No live Session or Worker owns it (its tab is gone). The 30-minute reaper deletes it once it pauses. */
  orphan: boolean;
  /** A cloud Worker's box (it belongs to a Session's Worker pane, not a Session tab). */
  worker: boolean;
  /** The Workspace the box was made for (its `shephrd_workspace` label), so an orphan still says where it came from. */
  workspaceName?: string;
}

export interface MachineNomacInfo {
  /** A NoMac Mac is running on the account (for this server's folder or another one). */
  running: boolean;
  /** Credit left on the account, from `nomac whoami`; absent when unread. */
  creditUsd?: number;
  /** NoMac's daily spend cap in USD (`SHEPHRD_NOMAC_DAILY_USD`, the Machines page, default 3), and credit used today (UTC, estimated from the credit drop). */
  capUsd?: number;
  spentTodayUsd?: number;
  /** The running Mac was started from another folder: Shephrd lists it but won't stop it. */
  elsewhere?: boolean;
  /** Set on a `nomac:<id>` row (one running Mac or job), absent on the account row. */
  mac?: NomacMacInfo;
}

/** One running NoMac Mac or job, from NoMac's session list. */
export interface NomacMacInfo {
  /** NoMac's session id (`ses_…`). */
  id: string;
  /** `queued`, `provisioning` or `ready`. */
  state: string;
  /** A one-off `nomac run` job rather than a Mac a Session started. */
  job: boolean;
  /** Epoch ms; absent when NoMac didn't say. */
  startedAt?: number;
  /** Cost so far (what NoMac reports as accrued). */
  costUsd?: number;
  /** When it stops by itself: the idle deadline (epoch ms) and the hard limit. */
  idleStopsAt?: number;
  stopsAt?: number;
  /** `recorded`: the box that ran `nomac start` told Shephrd (see `owner`). `unknown`: nobody did (started by hand, from another machine, or before this existed). */
  attribution: 'recorded' | 'unknown';
}

/**
 * Who uses a box or a NoMac Mac, in words (not tab ids). A Worker's box names its parent Session (`role: 'worker'`), so a
 * tap opens that Session. Absent on a box nobody owns (`box.orphan`) and on a Mac whose starter wasn't recorded
 * (`nomac.attribution: 'unknown'`).
 */
export interface MachineOwner {
  /** The Session's Orchestrator id (for a Worker: its parent Session), what "Open Session" opens. */
  sessionId: string;
  workspaceName: string | null;
  /** The Session's or Project's title (its plan title, else its tab name). */
  sessionTitle: string | null;
  branch: string | null;
  role: 'session' | 'worker';
  /** What this Session's boxes (its own and its Workers') cost today, summed from the box estimates; absent when none could be estimated. */
  sessionTodayUsd?: number;
}

/** What a Session can ask of the machine it runs on (`spawn_session` `needs`). Phase 0: accepted and logged, not yet used to place. */
export const NEEDS = ['xcode', 'simulator', 'gh', 'railway', 'vercel', 'nomac', 'gpu', 'heavy', 'local-files', 'os:linux'] as const;
export type Need = (typeof NEEDS)[number];

export type MachineOs = 'macos' | 'linux' | 'ios' | 'unknown';
export type CliLogin = 'logged-in' | 'absent';

/** What a machine can do (`server/src/machines/caps.ts`, derived per kind; read-only). */
export interface MachineCaps {
  os: MachineOs;
  arch: string | null;
  tags: string[];
  /** A Session's agent can run here. False for NoMac (a build target only) and for a phone. */
  agentHost: boolean;
  xcode: boolean;
  simulator: boolean;
  clis: { gh: CliLogin; railway: CliLogin; vercel: CliLogin };
  nomacAccess: boolean;
  gpu: boolean;
  diskFreeGb: number | null;
  /** `own`: this person's hardware. `provider`: a provider's machine. `ephemeral`: deleted after use. */
  trust: 'own' | 'provider' | 'ephemeral';
}

export interface MachineCapacity {
  /** Agent slots: the local-agent limit for the server; null where not counted. */
  slots: number | null;
  used: number | null;
  load: 'ok' | 'busy' | 'overloaded';
  usdPerHour: number | null;
  dailyBudgetLeftUsd: number | null;
}

export interface MachineHealth {
  reachable: boolean;
  /** Epoch ms of the last sign of life; null when unknown. */
  lastSeen: number | null;
  /** The wire the machine speaks: `local` (this server), `instabox`, `nomac`, `lan`. */
  protocol: 'local' | 'instabox' | 'nomac' | 'lan';
}

export interface Machine {
  /** Stable per machine: the server id, `device:<id>`, `box:<id>`, `nomac` (the account row), `nomac:<session id>` (one per running Mac or job). */
  id: string;
  kind: MachineKind;
  name: string;
  status: MachineStatus;
  /** One plain line for the row: "load 0.4×/core · 120 GB free", "phone · seen 2 min ago", "orphan: no Session owns it". */
  detail: string;
  cost?: MachineCost;
  /** Ids (Orchestrator ids) of the Sessions running there. */
  sessions: string[];
  actions: MachineAction[];
  /** Who uses it (boxes, and NoMac Macs whose starter was recorded). */
  owner?: MachineOwner;
  /** Exactly one of these, matching `kind`. */
  server?: MachineServerInfo;
  device?: MachineDeviceInfo;
  box?: MachineBoxInfo;
  nomac?: MachineNomacInfo;
  /** Capability model (phase 0 of placement); absent on `ssh`. */
  caps?: MachineCaps;
  capacity?: MachineCapacity;
  health?: MachineHealth;
}

/** `GET /api/machines`. */
export interface MachineList {
  serverId: string;
  serverName: string;
  generatedAt: number;
  machines: Machine[];
  /**
   * Cloud spend today (UTC day), estimated. `instaboxAccountTodayUsd` is the whole Instabox account; the daily cap
   * (`capUsd`, Settings → Instabox) applies to that total. `shephrdBoxesTodayUsd` is Shephrd's boxes alone, when the
   * provider can split it out: the sum of each Shephrd box's estimated cost today (`Machine.cost.spentUsd`). Absent when Instabox isn't set up.
   */
  spend?: { instaboxAccountTodayUsd?: number; shephrdBoxesTodayUsd?: number; capUsd?: number };
  /** One line per source that couldn't be read ("Instabox: not signed in"). Empty when every source answered. */
  notes: string[];
}
