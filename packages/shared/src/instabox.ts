/**
 * Settings → Instabox (docs/API.md "Instabox"): the account Sessions' boxes run on, and whether the orchestrator's
 * Sessions go to a box by default. Never a token value: the GitHub and Claude tokens are Instabox Secrets, known here by
 * name only. Swift mirror: `mac/…/Models/Instabox.swift`.
 */

/** A sign-in waiting for the user: open `url`, enter `code`. */
export interface InstaboxLogin {
  url: string;
  code: string;
}

/** `GET /api/instabox`, and the answer of every write below. */
export interface InstaboxStatus {
  /** The `instabox` CLI on the server's machine. */
  cli: 'ok' | 'missing';
  /** Shephrd is installing the CLI (`POST /api/instabox/login` on a machine without it); the sign-in follows by itself. */
  installing: boolean;
  /** Who the CLI is signed in as; null when signed out. */
  account: { login: string; plan: string | null } | null;
  /** A sign-in in progress (`POST /api/instabox/login`). */
  login: InstaboxLogin | null;
  /** Whether each Secret a box needs is in the account, and its name there. */
  github: InstaboxSecretStatus;
  claude: InstaboxSecretStatus;
  /** Signed in with both Secrets: boxes can run. */
  ready: boolean;
  /** The switch: every Session the orchestrator starts runs in a box. */
  enabled: boolean;
  /** Boxes alive at once, and today's spend (USD), past which no new box starts. */
  maxBoxes: number;
  dailyUsd: number;
  /** Shephrd's boxes alive now; null when unknown. */
  boxes: number | null;
  error: string | null;
}

export interface InstaboxSecretStatus {
  set: boolean;
  name: string;
}

/** `PUT /api/instabox/settings`: any part. Turning `enabled` on needs `ready` (409 otherwise). */
export interface InstaboxSettingsRequest {
  enabled?: boolean;
  maxBoxes?: number;
  dailyUsd?: number;
}

/**
 * `PUT /api/instabox/github` (a GitHub PAT; `POST /api/instabox/github/cli` takes no body and uses the `gh` sign-in on the
 * server's machine, which reaches every org the user is in) and `PUT /api/instabox/claude` (a `claude setup-token`
 * token).
 */
export interface InstaboxTokenRequest {
  token: string;
}

export interface InstaboxTokenResponse {
  status: InstaboxStatus;
  /** GitHub only: the open Workspaces' repos (`owner/repo`) this token can't see. */
  unreachable: string[];
  /** GitHub only: the user, then the orgs this token lists (a fine-grained PAT lists none). */
  owners: string[];
}
