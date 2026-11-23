import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { repoOfRemote } from '../workspace-agent/scope.ts';

const run = promisify(execFile);

/** The Workspace's GitHub `owner/repo` from its `origin` remote, as written there (case kept), or null. */
export async function originRepo(root: string): Promise<string | null> {
  if (!root) return null;
  const url = await run('git', ['-C', root, 'remote', 'get-url', 'origin'], { timeout: 5000 }).then((r) => r.stdout.trim(), () => '');
  return url ? repoOfRemote(url) : null;
}

/** The remote default branch name (`main`), from `origin/HEAD`, else `main`. */
export async function originDefault(root: string): Promise<string> {
  const ref = await run('git', ['-C', root, 'symbolic-ref', '--short', 'refs/remotes/origin/HEAD'], { timeout: 5000 }).then((r) => r.stdout.trim(), () => '');
  return ref.startsWith('origin/') ? ref.slice('origin/'.length) : 'main';
}
