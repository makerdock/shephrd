/**
 * Updates (docs/API.md "Updates"): how far the running server is behind `origin/main`. Swift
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
  /** Changes on main that touch the server, newest first, at most 20. */
  changes: UpdateChange[];
  behind: number;
  /** `POST /api/update/server` would work now; otherwise `blocked` says why, when there is something to say. */
  canApply: boolean;
  blocked: string | null;
}

/**
 * Sent on `GET /api/events` so every connected app can say why the server is about to be away, instead of "unreachable":
 *
 * - `updating`: an update is being applied; `step` is `UpdateStatus.running.step`.
 * - `restarting`: this process exits now and its supervisor starts it again (the update's last step, or a stop signal).
 * - `ready`: an update ended without a restart (it failed, or there was nothing to move): drop the notice.
 *
 * Nothing replays it: an app that connects later reads `GET /api/update` (`running`).
 */
export interface ServerLifecycleEvent {
  type: 'server-lifecycle';
  phase: 'updating' | 'restarting' | 'ready';
  step: string | null;
}

/** `GET /api/update?app=<commit>`, and the answer of every write. */
export interface UpdateStatus {
  server: UpdateTarget;
  /** Main's newest commit at the last check. */
  latest: UpdateChange | null;
  /** The last successful fetch (ms). */
  checkedAt: number | null;
  /** What is being applied, and the step it is at. */
  running: { target: 'server'; step: string } | null;
  error: string | null;
}
