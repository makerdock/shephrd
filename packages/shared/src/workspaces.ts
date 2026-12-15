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
export type OpenWorkspaceRequest = (
  | { root: string; repoUrl?: never; parentDir?: never }
  | { root?: never; repoUrl: string; parentDir: string }
) & {
  /**
   * One Workspace per git repo: a root (or origin remote) another live Workspace already has is refused with 409
   * `duplicate_repo`. true is the explicit "Open anyway".
   */
  allowDuplicateRepo?: boolean;
};

/**
 * The body of a 409 for a repo another live Workspace has: `error` is the message to show (it names that Workspace and its
 * path), `workspaceId` that Workspace. `duplicate_repo` can be overridden with `allowDuplicateRepo`; `inside_open_repo` (a
 * subfolder or linked worktree, which no Workspace opens on) can't. Strings only: the apps read `error` from a string map.
 */
export interface DuplicateRepoError {
  error: string;
  code: 'duplicate_repo' | 'inside_open_repo';
  workspaceId: string;
}

export interface OpenWorkspaceResult {
  workspaceId: string;
  root: string;
}
