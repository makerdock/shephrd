import { execFile } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { promisify } from 'node:util';

/** What git says about worktrees. Every read here is read-only; `retire.ts` is the only place that removes one. */

const run = promisify(execFile);
/** `GIT_OPTIONAL_LOCKS=0`: a `git status` here never writes the index an agent may be using. */
const ENV = { ...process.env, GIT_OPTIONAL_LOCKS: '0' };

export async function git(cwd: string, args: string[], timeout = 30_000): Promise<string> {
  const { stdout } = await run('git', ['-C', cwd, ...args], { timeout, env: ENV, maxBuffer: 64 * 1024 * 1024 });
  return stdout;
}

let adding: Promise<unknown> = Promise.resolve();
/**
 * Run a `git worktree add` after the ones before it. With `-b` from a remote branch it writes the upstream to the repo's
 * config, and git doesn't wait for that lock: of two at once (two Sessions starting), one fails.
 */
export function oneWorktreeAdd<T>(add: () => Promise<T>): Promise<T> {
  const next = adding.then(add, add);
  adding = next.catch(() => {});
  return next;
}

export interface LinkedWorktree {
  /** The worktree's top folder (git's own, so a subfolder resolves to it). */
  top: string;
  /** Its private git folder (`<repo>/.git/worktrees/<id>`). */
  gitDir: string;
  /** The repo's main checkout. */
  main: string;
  /** Null when HEAD is detached. */
  branch: string | null;
  head: string;
}

/** The linked worktree `dir` is in, or null: not a checkout, unreadable, or the repo's main checkout. */
export async function linkedWorktree(dir: string): Promise<LinkedWorktree | null> {
  if (!dir) return null;
  try {
    const out = await git(dir, ['rev-parse', '--path-format=absolute', '--show-toplevel', '--git-dir', '--git-common-dir']);
    const [top, gitDir, common] = out.trim().split('\n');
    if (!top || !gitDir || !common || gitDir === common) return null;
    const main = (await listWorktrees(top))[0]?.path;
    if (!main) return null;
    const head = (await git(dir, ['rev-parse', 'HEAD'])).trim();
    const branch = (await git(dir, ['rev-parse', '--abbrev-ref', 'HEAD'])).trim();
    return { top, gitDir, main, head, branch: branch === 'HEAD' ? null : branch };
  } catch {
    return null;
  }
}

export interface WorktreeEntry {
  path: string;
  /** Null: not locked. An empty string: locked without a reason. */
  locked: string | null;
}

/** `git worktree list`, the main checkout first. */
export async function listWorktrees(dir: string): Promise<WorktreeEntry[]> {
  return parseWorktreeList(await git(dir, ['worktree', 'list', '--porcelain', '-z']));
}

export function parseWorktreeList(out: string): WorktreeEntry[] {
  const list: WorktreeEntry[] = [];
  for (const line of out.split('\0')) {
    if (line.startsWith('worktree ')) list.push({ path: line.slice('worktree '.length), locked: null });
    else if (list.length && (line === 'locked' || line.startsWith('locked '))) list.at(-1)!.locked = line.slice('locked '.length);
  }
  return list;
}

export interface TreeChanges {
  /** Anything but a file missing from disk: edits, staged changes, new files. */
  edits: number;
  /** Tracked files missing from disk and nothing else: what a removal cut off halfway leaves. */
  missing: number;
}

export async function treeChanges(dir: string): Promise<TreeChanges> {
  const out = await git(dir, ['status', '--porcelain', '-z', '--untracked-files=all', '--no-renames'], 60_000);
  let edits = 0;
  let missing = 0;
  for (const line of out.split('\0')) {
    if (!line) continue;
    if (line.startsWith(' D ')) missing++;
    else edits++;
  }
  return { edits, missing };
}

/** Commits on no remote. */
export async function unpushedCommits(dir: string): Promise<number> {
  return Number((await git(dir, ['rev-list', '--count', 'HEAD', '--not', '--remotes'])).trim());
}

/** Folders a build or an install makes again, anywhere in the tree. */
const REGENERABLE = new Set(['node_modules', '.build', '.next', '.turbo', '.expo', '.cache', '.swiftpm', 'dist', 'build', 'out', 'coverage', 'DerivedData', 'Pods', 'target', 'xcuserdata', '__pycache__', '.pytest_cache', '.venv', 'venv', '.vercel', '.gradle']);
const JUNK = /(^|\/)(\.DS_Store|[^/]+\.(tsbuildinfo|log|pyc)|next-env\.d\.ts)$/;

/**
 * Ignored files git couldn't bring back: not a build's or an install's output, and not the same bytes in the main
 * checkout (a copied `.env` is). At most `limit` names.
 */
export async function irreplaceableIgnored(dir: string, main: string, limit = 5): Promise<string[]> {
  const out = await git(dir, ['ls-files', '-oi', '--exclude-standard', '--directory', '--no-empty-directory', '-z'], 60_000);
  const found: string[] = [];
  for (const entry of out.split('\0')) {
    if (!entry) continue;
    const parts = entry.split('/').filter(Boolean);
    if (parts.some((p) => REGENERABLE.has(p)) || JUNK.test(entry)) continue;
    if (same(path.join(dir, entry), path.join(main, entry))) continue;
    found.push(entry);
    if (found.length >= limit) break;
  }
  return found;
}

function same(a: string, b: string): boolean {
  try {
    // A symlink holds nothing of its own.
    if (fs.lstatSync(a).isSymbolicLink()) return true;
    const sa = fs.statSync(a);
    const sb = fs.statSync(b);
    if (!sa.isFile() || !sb.isFile() || sa.size !== sb.size || sa.size > 16 * 1024 * 1024) return false;
    return fs.readFileSync(a).equals(fs.readFileSync(b));
  } catch {
    return false;
  }
}

/** Newest sign of work in a worktree (ms): its folder, index or HEAD log changing. */
export function lastTouched(top: string, gitDir: string): number {
  let at = 0;
  for (const f of [top, path.join(gitDir, 'index'), path.join(gitDir, 'logs', 'HEAD'), path.join(gitDir, 'HEAD')]) {
    try {
      at = Math.max(at, fs.statSync(f).mtimeMs);
    } catch {
      // Not there.
    }
  }
  return at;
}

export const isUnder = (p: string, dir: string) => p === dir || p.startsWith(dir.endsWith(path.sep) ? dir : dir + path.sep);

/** `p` with symlinks resolved, as git and herdr may name it either way; `p` itself when it isn't there. */
export function real(p: string): string {
  try {
    return fs.realpathSync(p);
  } catch {
    return path.resolve(p);
  }
}
