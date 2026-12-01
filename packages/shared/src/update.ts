/**
 * Updates (docs/API.md "Updates"): how far the running server, and the Mac app asking, are behind `origin/main`. Swift
 * mirror: `mac/…/Models/Updates.swift`.
 */

/**
 * - `current`: nothing on main it lacks.
 * - `available`: main has changes for it, and everything in it is in main.
 * - `custom`: it has work that isn't in main (a branch build): updating would drop that, so it is never offered.
 * - `unknown`: its commit isn't known here.
 */
export type UpdateState = 'current' | 'available' | 'custom' | 'unknown';

export interface UpdateChange {
  commit: string;
  subject: string;
}

export interface UpdateTarget {
  /** The commit it runs, null when it doesn't say. */
  commit: string | null;
  state: UpdateState;
  /** Changes on main for this part (the server's folders, or the app's), newest first, at most 20. */
  changes: UpdateChange[];
  behind: number;
  /** `POST /api/update/server` or `/app` would work now; otherwise `blocked` says why, when there is something to say. */
  canApply: boolean;
  blocked: string | null;
}

/** `GET /api/update?app=<commit>`, and the answer of every write. */
export interface UpdateStatus {
  server: UpdateTarget;
  /** The Mac app at `?app=`; null without it. */
  app: UpdateTarget | null;
  /** Main's newest commit at the last check. */
  latest: UpdateChange | null;
  /** The last successful fetch (ms). */
  checkedAt: number | null;
  /** What is being applied, and the step it is at. */
  running: { target: 'server' | 'app'; step: string } | null;
  /** A built app, ready for the app to install: on this machine only. */
  build: { commit: string; path: string } | null;
  error: string | null;
}
