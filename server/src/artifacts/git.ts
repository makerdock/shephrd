import { execFile } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';

/**
 * The git side of plan artifacts: where a file lives (repo, branch, the commit that last touched it) and its text at a
 * commit or a branch tip. Worktrees share the primary repo's objects, so `git show <commit>:<path>` in the Workspace
 * root still works after a Session's worktree is removed.
 */

const SEARCH_PATH = ['/opt/homebrew/bin', '/usr/local/bin', '/usr/bin', '/bin', process.env.PATH ?? ''].join(':');

export function git(cwd: string, args: string[], timeoutMs = 5_000): Promise<string | null> {
  return new Promise((resolve) => {
    execFile('git', ['-C', cwd, ...args], { timeout: timeoutMs, env: { ...process.env, PATH: SEARCH_PATH }, maxBuffer: 8 << 20 }, (err, stdout) =>
      resolve(err ? null : stdout),
    );
  });
}

/** Files Shephrd picks up on its own: markdown under `docs/plans/`. */
export const PLAN_DIR = 'docs/plans';
export const isPlanPath = (p: string) => p.startsWith(`${PLAN_DIR}/`) && /\.md$/i.test(p);

/** Text files an agent may publish (a plan, PRD, note or brief is prose). */
export const PUBLISHABLE = /\.(md|markdown|txt)$/i;

/** A repo-relative path that can't climb out of the checkout or name a ref. */
export function safeRelPath(p: string): string | null {
  const norm = path.posix.normalize(p.replace(/\\/g, '/')).replace(/^\.\//, '');
  if (!norm || norm.startsWith('/') || norm === '..' || norm.startsWith('../') || norm.includes('/../') || norm.includes(':')) return null;
  return norm;
}

export interface RepoInfo {
  /** The checkout's top folder. */
  top: string;
  /** The shared `.git` folder (equal for a repo and all its worktrees). */
  commonDir: string;
  /** null on a detached HEAD. */
  branch: string | null;
}

export async function repoInfo(cwd: string): Promise<RepoInfo | null> {
  const out = await git(cwd, ['rev-parse', '--show-toplevel', '--git-common-dir', '--abbrev-ref', 'HEAD']);
  if (!out) return null;
  const [top, common, branch] = out.trim().split('\n');
  if (!top || !common) return null;
  const commonDir = path.resolve(top, common);
  return { top: fs.realpathSync(top), commonDir: fs.existsSync(commonDir) ? fs.realpathSync(commonDir) : commonDir, branch: branch && branch !== 'HEAD' ? branch : null };
}

/** Whether two folders are checkouts of the same repository (the primary one and its worktrees). */
export async function sameRepo(a: string, b: string): Promise<boolean> {
  const [x, y] = await Promise.all([repoInfo(a), repoInfo(b)]);
  return !!x && !!y && x.commonDir === y.commonDir;
}

export interface FileVersion {
  text: string;
  /** The commit that last touched the file, when the working copy matches it; null for uncommitted text. */
  commit: string | null;
  branch: string | null;
}

/** A file in a checkout as it is right now, and whether that text is committed. Null when it doesn't exist. */
export async function readWorkingFile(top: string, rel: string, branch: string | null): Promise<FileVersion | null> {
  const abs = path.resolve(top, rel);
  if (!abs.startsWith(`${top}${path.sep}`)) return null;
  let text: string;
  try {
    const real = fs.realpathSync(abs);
    if (!real.startsWith(`${top}${path.sep}`)) return null; // a symlink out of the checkout
    text = fs.readFileSync(real, 'utf8');
  } catch {
    return null;
  }
  const dirty = await git(top, ['status', '--porcelain', '--', rel]);
  const commit = dirty === '' ? (await git(top, ['log', '-1', '--format=%H', '--', rel]))?.trim() || null : null;
  return { text, commit, branch };
}

/** `git show <ref>:<path>` from any checkout of the repo; null when the ref or file is gone. */
export async function showAt(repo: string, ref: string, rel: string): Promise<string | null> {
  if (!/^[\w./-]+$/.test(ref) || ref.startsWith('-')) return null;
  return git(repo, ['show', `${ref}:${rel}`]);
}

/** Markdown under `docs/plans/` in a checkout: tracked and untracked (not ignored). */
export async function listPlanFiles(top: string): Promise<string[]> {
  const out = await git(top, ['ls-files', '--cached', '--others', '--exclude-standard', '--', PLAN_DIR]);
  if (!out) return [];
  return [...new Set(out.split('\n').map((l) => l.trim()).filter(isPlanPath))].filter((p) => fs.existsSync(path.join(top, p)));
}
