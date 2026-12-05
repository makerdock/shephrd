import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { real } from './git.ts';

const run = promisify(execFile);

/** Whether the repo has a commit to branch from. */
export async function hasCommits(root: string): Promise<boolean> {
  try {
    await run('git', ['-C', root, 'rev-parse', '--verify', '--quiet', 'HEAD'], { timeout: 5000 });
    return true;
  } catch {
    return false;
  }
}

export class PrimaryCheckoutError extends Error {}

/**
 * Whether an agent that works on a branch would start in the Workspace root: the primary checkout of a repo that has
 * commits. A Session lives in its own worktree (or box), never there: an agent in the primary checkout runs
 * `git checkout` / `git rebase` on the user's own files. The two sanctioned uses of the root are untouched: a repo
 * with no commits yet (a no-worktree Session has no branch to cut) and a Project, which has no branch of its own.
 */
export async function inPrimaryCheckout(cwd: string, root: string | null, branch: string | null): Promise<boolean> {
  if (!branch || !root || real(cwd) !== real(root)) return false;
  return hasCommits(root);
}

/** The guard for every place a branch-bound agent is started: refuses the Workspace root instead of opening a pane in it. */
export async function refuseWorkspaceRoot(cwd: string, root: string | null, branch: string | null): Promise<void> {
  if (await inPrimaryCheckout(cwd, root, branch)) {
    throw new PrimaryCheckoutError(`Refusing to start an agent for branch ${branch} in ${cwd}: that is the Workspace's primary checkout. A Session works in its own worktree or box.`);
  }
}
