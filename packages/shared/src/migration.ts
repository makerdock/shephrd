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
  /** The destination already had an identical memory, so it was kept instead. */
  memoriesKept: number;
  /** An existing Workspace override was left as it was. */
  playbookKept: boolean;
}
