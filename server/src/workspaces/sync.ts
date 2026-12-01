import { execFile } from 'node:child_process';
import type { WorkspaceSync } from '@shephrd/shared';
import { SEARCH_PATH } from '../pa/acpx.ts';

/**
 * Brings a Workspace's checkout up to date with its remote when that is safe, so its profile describes the code as it
 * is upstream. `git fetch`, then a fast-forward of the current branch to its upstream, and only when nothing can be
 * lost or disturbed: the branch has an upstream, has no commits of its own, has no uncommitted changes to tracked
 * files, and no agent of the Workspace is working (`canPull`). Anything else is left alone and said in `note`.
 * Never merges, rebases, stashes or touches another branch.
 */

const FETCH_TIMEOUT_MS = 60_000;

export function git(root: string, args: string[], timeout = 10_000): Promise<{ ok: boolean; out: string; err: string }> {
  return new Promise((resolve) => {
    execFile(
      'git',
      ['-C', root, ...args],
      {
        timeout,
        // Never wait on a credential or passphrase prompt: nobody is there to answer it.
        env: { ...process.env, PATH: SEARCH_PATH, GIT_TERMINAL_PROMPT: '0', GIT_ASKPASS: 'echo', SSH_ASKPASS: 'echo' },
      },
      (error, stdout, stderr) => resolve({ ok: !error, out: stdout.trim(), err: (stderr || error?.message || '').trim() }),
    );
  });
}

/** The last line of git's complaint, for a note. */
export const lastLine = (s: string) => s.split('\n').filter(Boolean).pop()?.replace(/^(fatal|error): /, '') ?? 'unknown error';

/** `root`'s HEAD, or null when it isn't a git checkout. */
export async function headOf(root: string): Promise<string | null> {
  const head = await git(root, ['rev-parse', 'HEAD']);
  return head.ok && head.out ? head.out : null;
}

/** Fetch and, when safe, fast-forward `root`. Null when `root` isn't a git checkout. */
export async function syncRepo(root: string, canPull: () => boolean): Promise<WorkspaceSync | null> {
  const before = await headOf(root);
  if (!before) return null;
  const result = (fields: Partial<WorkspaceSync>): WorkspaceSync => ({
    head: before,
    branch: null,
    upstream: null,
    ahead: 0,
    behind: 0,
    pulled: 0,
    note: null,
    syncedAt: Date.now(),
    ...fields,
  });

  const branch = await git(root, ['symbolic-ref', '--short', '-q', 'HEAD']);
  if (!branch.ok || !branch.out) return result({ note: 'Detached HEAD: not pulled.' });
  const upstream = await git(root, ['rev-parse', '--abbrev-ref', '--symbolic-full-name', '@{u}']);
  if (!upstream.ok || !upstream.out) return result({ branch: branch.out, note: `${branch.out} has no upstream: not pulled.` });
  const base = { branch: branch.out, upstream: upstream.out };

  const remote = upstream.out.split('/')[0]!;
  const fetch = await git(root, ['fetch', '--quiet', '--no-tags', remote], FETCH_TIMEOUT_MS);
  if (!fetch.ok) return result({ ...base, note: `Couldn't fetch ${remote}: ${lastLine(fetch.err)}` });

  const counts = await git(root, ['rev-list', '--left-right', '--count', 'HEAD...@{u}']);
  const [ahead = 0, behind = 0] = counts.out.split(/\s+/).map(Number);
  const at = { ...base, ahead, behind };
  if (behind === 0) return result(at);
  if (ahead > 0) return result({ ...at, note: `${branch.out} has diverged from ${upstream.out}: not pulled.` });

  const dirty = await git(root, ['status', '--porcelain', '--untracked-files=no']);
  if (!dirty.ok || dirty.out) return result({ ...at, note: 'Uncommitted changes: not pulled.' });
  if (!canPull()) return result({ ...at, note: 'An agent is working here: not pulled.' });

  const merge = await git(root, ['merge', '--ff-only', '--quiet', '@{u}'], FETCH_TIMEOUT_MS);
  if (!merge.ok) return result({ ...at, note: `Couldn't fast-forward: ${lastLine(merge.err)}` });
  return result({ ...at, head: (await headOf(root)) ?? before, behind: 0, pulled: behind });
}
