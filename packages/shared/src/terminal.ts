// Terminal: a persistent shell on the machine running the Shephrd server (`/api/terminals`, server/src/terminal).

/** One shell. `seq` is the newest output chunk, so a reconnect asks for `since=<seq>`. */
export interface TerminalInfo {
  id: string;
  /** Where the shell is now (after the last command). */
  cwd: string;
  shell: string;
  /** The server user's home folder, so the app can show `~`. */
  home: string;
  /** A command is running. */
  running: boolean;
  /** Exit code of the last finished command; null before the first. */
  exit: number | null;
  createdAt: number;
  seq: number;
  /** The Workspace whose tab this shell is (it started in that Workspace's root); null for one opened without. */
  workspaceId: string | null;
}

/** What `GET /api/terminals/:id/stream` sends (Server-Sent Events, one JSON per `data:` line). */
export type TerminalEvent =
  /** First frame: the shell as it is, and whether `since` fell off the kept scrollback. */
  | { type: 'hello'; info: TerminalInfo; truncated: boolean }
  /** Output, stdout and stderr merged, escape sequences removed, in order. */
  | { type: 'output'; seq: number; text: string }
  /** A command started or ended, or the shell moved. `command` is set while one runs. */
  | { type: 'state'; running: boolean; cwd: string; exit: number | null; command?: string }
  /** The shell is gone (exit, closed, replaced). Open a new one. */
  | { type: 'closed'; reason: string };

export interface TerminalRunRequest {
  command: string;
}
export interface TerminalCreateRequest {
  /** The Workspace this terminal is a tab of: it starts in that Workspace's root (unless `cwd` says otherwise). 404 if unknown. */
  workspaceId?: string;
  /** Start here; default the home folder. Must be an existing folder. */
  cwd?: string;
}
