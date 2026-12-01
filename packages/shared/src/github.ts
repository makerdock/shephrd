/**
 * Adding a Workspace from GitHub (`/api/github/*`, server/src/github/). The server lists the accounts its `gh` login can
 * reach (the user and their orgs), their repos, and clones one into the code folder (`~/Documents/code/<repo>` by
 * default) with `POST /api/workspaces`'s own clone code before opening it as a Workspace. Not on the
 * phone's allowlist; full-scope devices can use them.
 */

/**
 * Whether the `gh` login can list an owner's repos. `sso`: the org enforces SAML single sign-on and the GitHub CLI isn't
 * authorized for it yet. `restricted`: the org restricts third-party (OAuth) apps and hasn't approved the GitHub CLI.
 * `pending`: an invite the user hasn't accepted. `error`: GitHub answered something else.
 */
export type GithubOwnerAccess = 'ok' | 'sso' | 'restricted' | 'pending' | 'error';

/** The signed-in user or one of their orgs. */
export interface GithubOwner {
  login: string;
  /** Display name (a person's name, an org's name), or null. */
  name: string | null;
  avatarUrl: string | null;
  kind: 'user' | 'org';
  access: GithubOwnerAccess;
  /** One plain-English line on why repos can't be listed and what to do, when `access` isn't `ok`. */
  accessHint: string | null;
  /** Where to fix it on github.com (authorize SSO, request app access, accept the invite), or null. */
  accessUrl: string | null;
}

/**
 * `GET /api/github/owners`. `no-gh`: the GitHub CLI isn't installed on the server. `signed-out`: it is, with no login. `owners` is the user first, then their orgs by name.
 */
export interface GithubOwners {
  status: 'signed-in' | 'signed-out' | 'no-gh';
  viewer: string | null;
  owners: GithubOwner[];
  /** The folder repos are cloned into (`SHEPHRD_PROJECTS_DIR`, default `~/Documents/code`), or null when it isn't usable. */
  codeDir: string | null;
}

/** A repo this login already has as a Workspace: open now (`workspaceId`), or one that could be reopened. */
export interface GithubRepoWorkspace {
  state: 'open' | 'known';
  workspaceId: string | null;
  root: string;
}

export interface GithubRepo {
  /** `owner/name`. */
  fullName: string;
  owner: string;
  name: string;
  description: string | null;
  private: boolean;
  fork: boolean;
  archived: boolean;
  /** Last push (ms), or null for an empty repo. */
  pushedAt: number | null;
  defaultBranch: string | null;
  /** Set when the repo is already a Workspace here: the app shows "Open" instead of "Add". */
  workspace: GithubRepoWorkspace | null;
}

/**
 * `GET /api/github/owners/:owner/repos?q=&page=&perPage=`: one page of the owner's repos, most recently pushed first,
 * filtered by `q` (name or description, case-insensitive). `page` starts at 1.
 */
export interface GithubRepoPage {
  owner: string;
  query: string;
  page: number;
  perPage: number;
  /** Repos matching `query` across every page. */
  total: number;
  hasMore: boolean;
  /** The owner has more repos than the server reads: only the most recently pushed are listed and searched. */
  truncated: boolean;
  repos: GithubRepo[];
}

/** `POST /api/github/clone`. */
export interface GithubCloneRequest {
  fullName: string;
}

/**
 * A clone and open in progress (`POST /api/github/clone` → 202, then poll `GET /api/github/clone/:id`). `cloning` runs
 * git (with `phase`/`percent` from its progress), `opening` opens the Workspace, `done` carries
 * `workspaceId`, `failed` a plain-English `error`. `reused`: the folder already held this repo, so nothing was cloned.
 */
export interface GithubCloneJob {
  id: string;
  fullName: string;
  state: 'cloning' | 'opening' | 'done' | 'failed';
  /** "Downloading", "Unpacking", "Checking out files"…, or null before git reports. */
  phase: string | null;
  /** 0–100 over the whole clone, or null before git reports. */
  percent: number | null;
  /** The folder it clones into (or reused). */
  dest: string;
  reused: boolean;
  workspaceId: string | null;
  error: string | null;
  startedAt: number;
}
