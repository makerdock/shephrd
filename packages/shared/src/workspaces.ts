/**
 * Adding and reopening Workspaces (`GET /api/workspaces/known`, `POST /api/workspaces`). A Workspace is a herdr
 * workspace on a git repo's main checkout under the user's home. Open an existing repo or clone a network URL first.
 */

/** A repo Shephrd has had open before (it ran a Workspace agent there) with no herdr workspace open on it now. */
export interface KnownWorkspace {
  /** The repo's real path. */
  root: string;
  /** Its profile's name when it was profiled, else the folder name. */
  name: string;
  /** When its Workspace agent last ran (ms). */
  lastSeenAt: number;
}

export interface KnownWorkspaces {
  known: KnownWorkspace[];
  /** The user's home: paths outside it are refused. Shown as a hint ("~/…"). */
  home: string;
}

/** `POST /api/workspaces`. Exactly one source: existing root (absolute or ~/…), or a network clone. */
export type OpenWorkspaceRequest =
  | { root: string; repoUrl?: never; parentDir?: never }
  | { root?: never; repoUrl: string; parentDir: string };

export interface OpenWorkspaceResult {
  workspaceId: string;
  root: string;
}
