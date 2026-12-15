/**
 * Moving Workspaces between machines (docs/plans/workspace-migration.md). The Mac relays everything: it reads a
 * `MigrationManifest` and its blobs from the source server and writes them to the destination server. Nothing here holds
 * a credential or a harness's own resume id. Mirrored in Swift: mac/Sources/Shephrd/Models/MachineMove.swift.
 */

export type MigrationFormat = 'shephrd-migration';
export type MigrationVersion = 1;

/** A GitHub repo, whatever its remote is spelled like. `key` is what two machines compare. */
export interface RepoIdentity {
  /** `github.com/<owner>/<repo>`, lower case. */
  key: string;
  owner: string;
  repo: string;
}

/** One table's rows in a manifest, as plain JSON objects with export-local ids and no machine-specific resume ids. */
export interface MigrationRecords {
  table: MigrationTable;
  rows: Record<string, unknown>[];
}

export type MigrationTable =
  | 'requests'
  | 'plans'
  | 'list_items'
  | 'closed_sessions'
  | 'memory'
  | 'artifacts'
  | 'artifact_actions'
  | 'reminders'
  | 'meetings'
  | 'alignments'
  | 'feed'
  | 'feedback_reports'
  | 'attention_dismissed'
  | 'attention_snoozed'
  | 'attention_cleared'
  | 'attention_settled'
  | 'attention_done';

/** Something that exists on the source and does not move, with why. Counted, so nothing goes missing quietly. */
export interface MigrationExclusion {
  what: string;
  count: number;
  reason: string;
}

/** A file carried beside the manifest, addressed by its content. `path` is relative to the destination data folder's area. */
export interface MigrationBlob {
  sha256: string;
  bytes: number;
  kind: 'artifact' | 'upload' | 'git-bundle';
  /** Relative, forward slashes, no `.`/`..`/empty segment; the artifact or upload id comes first. */
  path: string;
}

export interface MigrationManifest {
  format: MigrationFormat;
  version: MigrationVersion;
  /** Stable for one project's export: the destination derives its job id from it. */
  exportId: string;
  createdAt: number;
  source: { serverId: string; name: string };
  repo: RepoIdentity;
  workspace: {
    /** The source's herdr workspace id: an export-local id, remapped on import. */
    id: string;
    name: string;
    /** No open herdr workspace had this id. */
    archived: boolean;
  };
  /** Every id of the source that appears in `records`, by what it names. */
  ids: { orchestrators: string[]; requests: string[]; closedSessions: string[]; artifacts: string[]; other: string[] };
  records: MigrationRecords[];
  /** The Workspace's own playbook override. The global playbook never moves. */
  playbookOverride: string | null;
  blobs: MigrationBlob[];
  exclusions: MigrationExclusion[];
  git: MigrationGit;
  handoffs: MigrationHandoff[];
}

/**
 * The source's git state. The bundle carries objects only: this is the list of what must exist on the destination. A
 * place-templated path starts with `{{shephrd:root}}`, `{{shephrd:worktrees}}` or `{{shephrd:home}}`.
 */
export interface MigrationGit {
  /** Every local branch. `pushed`: GitHub had that commit at the scan. */
  branches: { name: string; head: string; pushed: boolean }[];
  /**
   * The checkout first, then its worktrees. `path` is null when it is under no known place; `branch` is null when
   * detached. `snapshot` (a commit on `head`) and `tree` hold its uncommitted work, both null when it has none.
   */
  worktrees: { path: string | null; branch: string | null; head: string; snapshot: string | null; tree: string | null }[];
  /** Newest first, as `git stash list`. */
  stashes: { position: number; commit: string; message: string }[];
  /** The `git-bundle` blob, or null when GitHub has everything. */
  bundleSha256: string | null;
}

/** What a Session that was open is told when it is reopened on the destination. Keyed by its export-local closed id. */
export interface MigrationHandoff {
  closedSessionId: string;
  text: string;
}

export interface MigrationInventoryProject {
  workspaceId: string;
  name: string;
  root: string | null;
  archived: boolean;
  repo: RepoIdentity | null;
  /** Rows per table, read in full rather than from a paged list. */
  counts: Partial<Record<MigrationTable, number>>;
  openOrchestrators: number;
  archivedItems: number;
  pendingDecisions: number;
  exclusions: MigrationExclusion[];
  /** Why it can't be selected, in plain words. Empty when it can. */
  blockers: string[];
}

export interface MigrationInventory {
  at: number;
  projects: MigrationInventoryProject[];
}

export interface MigrationImportResult {
  exportId: string;
  workspaceId: string;
  /** Already imported earlier: nothing was written this time. */
  replayed: boolean;
  inserted: Partial<Record<MigrationTable, number>>;
  /** The destination already had an identical memory, so it was kept instead; or the user had deleted it there, so it stays deleted. */
  memoriesKept: number;
  /** An existing Workspace override was left as it was. */
  playbookKept: boolean;
}

// ---- Transfer and jobs: the HTTP contract ------------------------------------------------------------------------------
//
// Full-scope devices and loopback only. Never on the phone's allowlist. A chunk is at most 4 MB of raw bytes.
//
// Source:
//   GET    /migration/inventory                          → MigrationInventory
//   GET    /migration/storage                            → MigrationStorage (either side)
//   POST   /migration/exports {workspaceIds}             → 202 MigrationExport[]; same Workspace, same unfinished export
//   GET    /migration/exports            /exports/:id     → MigrationExport[] / MigrationExport
//   GET    /migration/exports/:id/manifest?offset=       → raw chunk
//   GET    /migration/exports/:id/blobs/:sha256?offset=  → raw chunk
//                                                          416 past the end; 409 when the file changed since the scan
//   POST   /migration/exports/:id/recheck                → MigrationExport: `failed` when the project changed since the scan
//   POST   /migration/exports/:id/receipt                → MigrationReceipt in, MigrationExport (state `moved`) out
//   DELETE /migration/exports/:id                        → drops its staging files only; 409 once `moved`
// Destination:
//   POST   /migration/jobs  MigrationJobRequest          → 202 MigrationJob; the same export is the same job
//   GET    /migration/jobs               /jobs/:id        → MigrationJob[] / MigrationJob
//   PUT    /migration/jobs/:id/manifest?offset=          → MigrationUpload; 409 MigrationUploadRefused on a wrong offset,
//                                                          422 with problem `checksum` (dropped; send it from 0)
//   PUT    /migration/jobs/:id/blobs/:sha256?offset=     → MigrationUpload
//   POST   /migration/jobs/:id/{start,retry,pause,cancel} → MigrationJob; cancel is 409 once imported
//   POST   /migration/jobs/:id/assist                    → MigrationJob; 409 unless a step failed
// Nothing is pushed: a client polls the two lists. A chunk's content type is anything but JSON.

export interface MigrationStorage {
  path: string;
  freeBytes: number;
  totalBytes: number;
}

/** Bytes a project needs on the destination. Every figure is an estimate except `blobs`, which is measured. */
export interface MigrationEstimate {
  /** The project's checkout and worktrees on the source, regenerable folders (node_modules, build output) left out. */
  sourceUsageBytes: number;
  blobBytes: number;
  stagingBytes: number;
  cloneBytes: number;
  worktreeBytes: number;
  headroomBytes: number;
  /** What must be free before it starts: the sum of the parts. */
  requiredBytes: number;
}

/** Something about the source's files the user must settle before a project can move. */
export interface MigrationBlocker {
  kind: 'no-remote' | 'missing-folder' | 'agent-working' | 'git-operation' | 'credential-file' | 'submodule' | 'lfs' | 'unreadable' | 'too-large';
  message: string;
  /** Relative paths it is about, at most 20. Never file contents. */
  paths: string[];
}

export type MigrationExportState = 'scanning' | 'blocked' | 'ready' | 'failed' | 'moved';

export interface MigrationExport {
  exportId: string;
  workspaceId: string;
  name: string;
  repo: RepoIdentity | null;
  state: MigrationExportState;
  blockers: MigrationBlocker[];
  error: string | null;
  /** Set when `ready`. The hash is of the manifest's bytes as served (canonical JSON). */
  manifestSha256: string | null;
  manifestBytes: number;
  blobCount: number;
  estimate: MigrationEstimate | null;
  receipt: MigrationReceipt | null;
  createdAt: number;
  updatedAt: number;
}

export interface MigrationJobRequest {
  exportId: string;
  manifestSha256: string;
  manifestBytes: number;
  repo: RepoIdentity;
  name: string;
  estimate: MigrationEstimate;
}

export interface MigrationUpload {
  /** Bytes stored so far: where the next chunk goes. */
  stored: number;
  complete: boolean;
}

/** The 409 of either upload route (and the 422 of a bad checksum): what is stored, so the sender resumes there. */
export interface MigrationUploadRefused extends MigrationUpload {
  error: string;
  problem?: MigrationProblem;
}

export type MigrationStep = 'preflight' | 'transfer' | 'clone' | 'restore' | 'import' | 'verify' | 'receipt';

/** `waiting`: for the Mac to send bytes. `paused`: by the user, or short of disk. `blocked`: needs the user. */
export type MigrationJobState = 'waiting' | 'running' | 'paused' | 'blocked' | 'failed' | 'cancelled' | 'done';

export interface MigrationProblem {
  code: 'disk' | 'auth' | 'network' | 'conflict' | 'incompatible' | 'checksum' | 'verify' | 'internal';
  /** One plain sentence. Redacted. */
  message: string;
  /** The exact thing the user must do, when only they can (sign in to GitHub). */
  command: string | null;
}

export interface MigrationAssist {
  state: 'starting' | 'working' | 'checking' | 'solved' | 'gave-up';
  step: MigrationStep;
  paneId: string | null;
  attempts: number;
  maxAttempts: number;
  note: string | null;
}

export interface MigrationJob {
  id: string;
  exportId: string;
  name: string;
  repo: RepoIdentity;
  state: MigrationJobState;
  step: MigrationStep;
  /** Steps finished, in order. A retry starts at the first one that isn't here. */
  done: MigrationStep[];
  /** 0–1 within `step`, or null. */
  progress: number | null;
  problem: MigrationProblem | null;
  assist: MigrationAssist | null;
  estimate: MigrationEstimate;
  /** Read again before each step. */
  storage: MigrationStorage | null;
  /** Complete blobs, so a Mac that restarts sends only the rest. */
  blobsStored: string[];
  workspaceId: string | null;
  root: string | null;
  /** Anything kept beside the destination's own work: `feature` → `migrated/feature`. */
  renamedBranches: { from: string; to: string }[];
  receipt: MigrationReceipt | null;
  createdAt: number;
  updatedAt: number;
}

/** What the destination verified. The source archives its records only when this matches its own export. */
export interface MigrationReceipt {
  exportId: string;
  manifestSha256: string;
  destination: { serverId: string; name: string };
  workspaceId: string;
  /** Rows in place per table, kept memories included. */
  counts: Partial<Record<MigrationTable, number>>;
  blobs: number;
  /**
   * The source's branch → commit, as found in the destination checkout (under its name or its rename). Also
   * `stash@{n}` → the stash commit, and `wip@{n}` → the snapshot tree of the manifest's nth worktree.
   */
  heads: Record<string, string>;
  verifiedAt: number;
}
