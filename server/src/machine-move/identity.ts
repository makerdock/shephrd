import type { RepoIdentity } from '@shephrd/shared';

/**
 * One GitHub repo, whatever its remote is spelled like: https, ssh, scp form, `ssh.github.com:443`, user info, `.git`,
 * a trailing slash and letter case are all the same repo. Anything that isn't github.com is null (never a lookalike host
 * or a path that only contains the name).
 */
const REMOTE = /^(?:https?:\/\/(?:[^/@\s]*@)?(?:www\.)?github\.com(?::443)?\/|ssh:\/\/(?:git@)?(?:ssh\.)?github\.com(?::\d+)?\/|git:\/\/github\.com\/|(?:git@)?(?:ssh\.)?github\.com:(?!\/\/))\/?([^/\s:@?#]+)\/([^/\s:@?#]+?)(?:\.git)?\/*$/i;

export function repoIdentity(remote: string | null | undefined): RepoIdentity | null {
  const m = REMOTE.exec((remote ?? '').trim());
  if (!m) return null;
  const [owner, repo] = [m[1]!.toLowerCase(), m[2]!.toLowerCase()];
  if (!/^[a-z0-9](?:[a-z0-9-]{0,38})$/.test(owner) || !/^[a-z0-9_.-]{1,100}$/.test(repo) || repo === '.' || repo === '..') return null;
  return { key: `github.com/${owner}/${repo}`, owner, repo };
}
