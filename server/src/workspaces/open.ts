import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import type { DatabaseSync } from 'node:sqlite';
import type { KnownWorkspace } from '@shephrd/shared';

/**
 * Opening a Workspace for a repo on this Mac (`POST /api/workspaces`) and the repos it could reopen
 * (`GET /api/workspaces/known`). Both are reachable from a paired phone (server/src/lan/app.ts), so the path a client
 * sends is checked strictly before herdr sees it: no `..`, resolved through symlinks, strictly inside the home
 * directory, an existing git repo's main checkout, and not already open. Nothing is cloned or created.
 */

export class RootError extends Error {
  status: number;
  workspaceId?: string;
  constructor(status: number, message: string, workspaceId?: string) {
    super(message);
    this.status = status;
    this.workspaceId = workspaceId;
  }
}

export interface RootCheckOptions {
  home?: string;
  /** Roots of the Workspaces open now, with their ids. */
  open: { id: string; root: string | null }[];
}

function real(p: string): string | null {
  try {
    return fs.realpathSync(p);
  } catch {
    return null;
  }
}

/** The checked real path for `input`, or a `RootError` (400 bad input, 403 outside home, 404 missing, 409 open). */
export function checkRoot(input: unknown, opts: RootCheckOptions): string {
  const home = opts.home ?? os.homedir();
  if (typeof input !== 'string') throw new RootError(400, 'root must be a path');
  const raw = input.trim();
  if (!raw || raw.length > 1024 || raw.includes('\0')) throw new RootError(400, 'root must be a path');
  // Checked on the raw input: expanding `~/` with `path.join` would normalise a `..` away before it was seen.
  if (raw.split(/[\\/]+/).includes('..')) throw new RootError(400, 'root must not contain ..');
  const expanded = raw === '~' ? home : raw.startsWith('~/') ? path.join(home, raw.slice(2)) : raw;
  if (!path.isAbsolute(expanded)) throw new RootError(400, 'root must be an absolute path or start with ~/');

  const realHome = real(home) ?? path.resolve(home);
  const root = real(expanded);
  if (!root) throw new RootError(404, `No folder at ${raw}. Shephrd opens existing repos; it doesn't clone or create them.`);
  if (!root.startsWith(realHome + path.sep)) throw new RootError(403, 'Only repos inside your home folder can be opened.');
  if (!fs.statSync(root).isDirectory()) throw new RootError(400, `${raw} is not a folder`);
  const git = path.join(root, '.git');
  let gitStat: fs.Stats | null = null;
  try {
    gitStat = fs.lstatSync(git);
  } catch {
    // not a repo
  }
  if (!gitStat) throw new RootError(422, `${raw} is not a git repo (no .git). Shephrd doesn't create repos.`);
  if (!gitStat.isDirectory()) throw new RootError(422, `${raw} is a git worktree; open its main checkout instead.`);

  for (const ws of opts.open) {
    if (ws.root && (ws.root === root || real(ws.root) === root)) throw new RootError(409, 'That repo is already open.', ws.id);
  }
  return root;
}

/**
 * Repos a Workspace agent has run in (`workspace_agents`, newest first) that have no Workspace open now and still pass
 * `checkRoot`, one entry per root.
 */
export function knownRoots(db: DatabaseSync, opts: RootCheckOptions & { name?: (root: string) => string | null }): KnownWorkspace[] {
  const rows = db
    .prepare(`SELECT root, MAX(updated_at) AS at FROM workspace_agents GROUP BY root ORDER BY at DESC`)
    .all() as { root: string; at: number }[];
  const out: KnownWorkspace[] = [];
  for (const row of rows) {
    let root: string;
    try {
      root = checkRoot(row.root, opts);
    } catch {
      continue;
    }
    if (out.some((k) => k.root === root)) continue;
    out.push({ root, name: opts.name?.(root) ?? path.basename(root), lastSeenAt: row.at });
  }
  return out;
}
