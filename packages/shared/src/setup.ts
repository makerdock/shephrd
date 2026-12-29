/**
 * Server setup (docs/API.md "Server setup"): whether the machine this server runs on has what Shephrd needs, GitHub's
 * CLI and at least one harness, both signed in. The apps hide everything else until `ready`. NoMac and Paron are optional and
 * never count; Instabox has its own routes (`instabox.ts`). Never a token. Swift mirror: `mac/…/Models/Setup.swift`.
 */

export type SetupToolId = 'gh' | 'claude' | 'codex' | 'opencode' | 'devin' | 'nomac' | 'paron';

/** `github`: required. `harness`: one of them is required. `extra`: optional. */
export type SetupToolKind = 'github' | 'harness' | 'extra';

/** A sign-in waiting for the user: open `url`, then enter `code` there, or (`paste`) paste here the code that page shows. */
export interface SetupLogin {
  url: string;
  code: string | null;
  paste: boolean;
}

export interface SetupTool {
  id: SetupToolId;
  name: string;
  kind: SetupToolKind;
  installed: boolean;
  version: string | null;
  /** Null: couldn't be checked (offline, a timeout), which never locks the user out. */
  signedIn: boolean | null;
  account: string | null;
  /** Installed and not known to be signed out. */
  ready: boolean;
  /** `POST /api/setup/:tool/start` can install it and sign it in (Paron has no sign-in). False: only detected. */
  canStart: boolean;
  /** What `start` is doing now. */
  phase: 'installing' | 'signing-in' | null;
  login: SetupLogin | null;
  error: string | null;
}

/** `GET /api/setup`, and the answer of every write below it. */
export interface SetupStatus {
  /** GitHub and at least one harness are ready. */
  ready: boolean;
  tools: SetupTool[];
}

/** `POST /api/setup/:tool/code`: the code a `paste` sign-in page showed. */
export interface SetupCodeRequest {
  code: string;
}
