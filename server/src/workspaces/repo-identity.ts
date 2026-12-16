import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFile } from 'node:child_process';

/**
 * One Workspace per git repo. A repo is the same repo when it has the same git root, or the same origin remote (another
 * clone, or a subfolder of one). `findDuplicateRepo` is read-only: it never touches a Workspace that exists.
 */

export interface RepoIdentity {
  /** `git rev-parse --show-toplevel`, resolved through symlinks. */
  top: string;
  /** The origin remote, normalised (`host/owner/repo`), or null without one. */
  origin: string | null;
}

/** `git@github.com:Owner/Repo.git`, `https://github.com/owner/repo/` and `ssh://git@github.com/owner/repo` are one repo. */
export function normalizeOrigin(url: string): string | null {
  const raw = url.trim();
  if (!raw) return null;
  const scp = raw.includes('://') ? null : /^(?:[^@/\s]+@)?([^:/\s]+):(.+)$/.exec(raw);
  let host: string;
  let repoPath: string;
  if (scp) {
    host = scp[1]!;
    repoPath = scp[2]!;
  } else {
    try {
      const u = new URL(raw);
      host = u.hostname;
      repoPath = u.pathname;
    } catch { return null; }
  }
  repoPath = repoPath.replace(/^\/+|\/+$/g, '').replace(/\.git$/i, '');
  if (!host || !repoPath) return null;
  return `${host}/${repoPath}`.toLowerCase();
}

function git(dir: string, args: string[]): Promise<string | null> {
  return new Promise((resolve) => {
    execFile('git', ['-C', dir, ...args], { timeout: 5000 }, (err, stdout) => resolve(err ? null : stdout.trim() || null));
  });
}

/** The git root and origin of the repo `dir` is in, or null outside git (or when `dir` is not a folder). */
export async function repoIdentity(dir: string): Promise<RepoIdentity | null> {
  let real: string;
  try {
    real = fs.realpathSync(dir);
    if (!fs.statSync(real).isDirectory()) return null;
  } catch { return null; }
  const top = await git(real, ['rev-parse', '--show-toplevel']);
  if (!top) return null;
  const origin = await git(real, ['remote', 'get-url', 'origin']);
  let realTop = top;
  try { realTop = fs.realpathSync(top); } catch { /* keep git's */ }
  return { top: realTop, origin: origin ? normalizeOrigin(origin) : null };
}

/**
 * A folder's repo for merging herdr workspaces: `key` is the repo's git common dir (the main checkout's `.git`, the same
 * from a subfolder or any linked worktree), else its normalised origin when git gives no common dir. `root` is the main
 * checkout (the common dir's parent) when the key is a git one. The merge rule: same `key`, so two clones of one origin
 * merge only through the origin fallback.
 */
export interface RepoRef {
  key: string;
  root: string | null;
}

const realOrNull = (p: string): string | null => {
  try { return fs.realpathSync(p); } catch { return null; }
};

/** The `RepoRef` of the repo `dir` is in (any subfolder, main checkout or linked worktree), or null outside git. */
export async function repoRef(dir: string): Promise<RepoRef | null> {
  const real = realOrNull(dir);
  if (!real) return null;
  try { if (!fs.statSync(real).isDirectory()) return null; } catch { return null; }
  const common = await git(real, ['rev-parse', '--path-format=absolute', '--git-common-dir']);
  const commonReal = common ? realOrNull(common) : null;
  if (commonReal) {
    // A bare repo has no main checkout: its common dir is the repo, so it has a key but no root.
    const root = path.basename(commonReal) === '.git' ? path.dirname(commonReal) : null;
    return { key: `git:${commonReal}`, root };
  }
  const origin = await git(real, ['remote', 'get-url', 'origin']);
  return origin ? originRef(origin) : null;
}

/** The origin fallback key: ssh, https and `.git` forms of one remote are one repo. */
export function originRef(url: string): RepoRef | null {
  const norm = normalizeOrigin(url);
  return norm ? { key: `origin:${norm}`, root: null } : null;
}

/** `repoRef` with a cache by real path (60 s, failures too) and one git run per folder at a time. */
export function cachedRepoRef(ttlMs = 60_000, now: () => number = Date.now, resolve: (dir: string) => Promise<RepoRef | null> = repoRef) {
  const cache = new Map<string, { at: number; ref: Promise<RepoRef | null> }>();
  return (dir: string): Promise<RepoRef | null> => {
    const k = realOrNull(dir) ?? dir;
    const hit = cache.get(k);
    if (hit && now() - hit.at < ttlMs) return hit.ref;
    const ref = resolve(dir).catch(() => null);
    cache.set(k, { at: now(), ref });
    return ref;
  };
}

export interface LiveWorkspace {
  id: string;
  name: string;
  root: string | null;
}

export interface DuplicateRepo {
  workspace: LiveWorkspace;
  reason: 'same-root' | 'same-origin';
}

/** The live Workspace that already covers the repo `candidate` is in, or null (also for a non-git folder). */
export async function findDuplicateRepo(candidate: string, live: LiveWorkspace[]): Promise<DuplicateRepo | null> {
  const mine = await repoIdentity(candidate);
  if (!mine) return null;
  for (const ws of live) {
    if (!ws.root) continue;
    const theirs = await repoIdentity(ws.root);
    if (!theirs) continue;
    if (theirs.top === mine.top) return { workspace: ws, reason: 'same-root' };
    if (mine.origin && theirs.origin === mine.origin) return { workspace: ws, reason: 'same-origin' };
  }
  return null;
}

/** The live Workspace whose repo has this origin, or null: the check for a URL, before anything is cloned. */
export async function findOpenOrigin(url: string, live: LiveWorkspace[]): Promise<DuplicateRepo | null> {
  const origin = normalizeOrigin(url);
  if (!origin) return null;
  for (const ws of live) {
    if (ws.root && (await repoIdentity(ws.root))?.origin === origin) return { workspace: ws, reason: 'same-origin' };
  }
  return null;
}

/** The message a refused add carries. */
export function duplicateMessage(dup: DuplicateRepo): string {
  const { name, root } = dup.workspace;
  return `This is the same repo as ${name} (${root}). Open that Workspace instead.`;
}

/** `~/…` and relative-free expansion for the pre-check, which runs before `checkRoot` has judged the path. */
export function expandHome(input: string, home = os.homedir()): string {
  const raw = input.trim();
  return raw === '~' ? home : raw.startsWith('~/') ? path.join(home, raw.slice(2)) : raw;
}
