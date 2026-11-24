/**
 * Adding and reopening Workspaces (`GET /api/workspaces/known`, `POST /api/workspaces`). A Workspace is a herdr
 * workspace on a git repo's main checkout; these open one for a repo under the user's home. Nothing is cloned or
 * created: the folder must already be a git repo.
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

/** `POST /api/workspaces`. `root` is absolute or `~/…`. */
export interface OpenWorkspaceRequest {
  root: string;
}

export interface OpenWorkspaceResult {
  workspaceId: string;
  root: string;
}
