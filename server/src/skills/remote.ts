import { execFile } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { overLimit, skillLimits } from './limits.ts';

/**
 * Git reads for the update check and the on-demand diff. Nothing here touches the content store: `lsRemote` only lists
 * refs, and `fetchQuarantine` fetches one commit into a throwaway bare repo under the OS temp dir that is deleted
 * before the call returns. Output is capped, nothing in a fetched file is executed (only `git cat-file`/`ls-tree`
 * read it) and no file content is ever logged.
 */

export const REPO_RE = /^[A-Za-z0-9][A-Za-z0-9._-]*\/[A-Za-z0-9][A-Za-z0-9._-]*$/;
export const SHA_RE = /^[0-9a-f]{40}$/;
const REF_RE = /^[A-Za-z0-9][A-Za-z0-9._/-]{0,199}$/;

export interface RemoteOptions {
  /** Where `owner/repo` lives; GitHub over https unless a test points it at a local bare repo. */
  remoteUrl?: (repo: string) => string;
  /** git's `protocol.allow` for the fetch: `user` for tests that use a file path. */
  allowProtocol?: 'always' | 'user';
  timeoutMs?: number;
}

export interface RemoteFile {
  path: string;
  content: Buffer;
}

const defaultUrl = (repo: string) => `https://github.com/${repo}.git`;

function git(args: string[], opts: { cwd?: string; timeout: number; input?: never; maxBuffer?: number; encoding?: 'buffer' }): Promise<Buffer> {
  return new Promise((resolve, reject) => {
    execFile(
      'git',
      ['-c', 'core.hooksPath=/dev/null', '-c', 'credential.helper=', ...args],
      {
        cwd: opts.cwd,
        timeout: opts.timeout,
        maxBuffer: opts.maxBuffer ?? 4_000_000,
        encoding: 'buffer',
        env: { PATH: process.env.PATH ?? '', HOME: process.env.HOME ?? '', GIT_TERMINAL_PROMPT: '0', GIT_CONFIG_NOSYSTEM: '1' },
      },
      (err, stdout) => (err ? reject(new Error('git failed')) : resolve(stdout)),
    );
  });
}

/** The commit SHA `ref` (default `HEAD`) points at on the remote, or undefined. No clone. */
export async function lsRemote(repo: string, ref: string | undefined, o: RemoteOptions = {}): Promise<string | undefined> {
  if (!REPO_RE.test(repo) || (ref && !REF_RE.test(ref))) return undefined;
  const want = ref ?? 'HEAD';
  const patterns = want === 'HEAD' ? ['HEAD'] : [want, `refs/heads/${want}`, `refs/tags/${want}`, `refs/tags/${want}^{}`];
  const out = await git(['ls-remote', '--', (o.remoteUrl ?? defaultUrl)(repo), ...patterns], { timeout: o.timeoutMs ?? 30_000 });
  const rows = out
    .toString('utf8')
    .split('\n')
    .map((l) => l.split('\t') as [string, string])
    .filter(([sha, name]) => SHA_RE.test(sha) && !!name);
  // An annotated tag's peeled commit wins over the tag object.
  const pick = rows.find(([, n]) => n.endsWith('^{}')) ?? rows.find(([, n]) => n === want || n === 'HEAD' || n.startsWith('refs/heads/')) ?? rows[0];
  return pick?.[0];
}

export interface Quarantined {
  treeSha?: string;
  files: RemoteFile[];
}

/**
 * Fetch commit `sha` (shallow) into a temp repo and read `skillPath` from it. `withBlobs: false` lists the tree only
 * (blobless fetch) for the cheap "did this folder change" test. The temp repo is removed in `finally`.
 */
export async function fetchQuarantine(repo: string, sha: string, skillPath: string, withBlobs: boolean, o: RemoteOptions = {}): Promise<Quarantined> {
  if (!REPO_RE.test(repo) || !SHA_RE.test(sha) || skillPath.startsWith('/') || skillPath.split('/').includes('..') || skillPath.includes('\0')) throw new Error('bad ref');
  const timeout = o.timeoutMs ?? 60_000;
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'shephrd-skill-'));
  try {
    await git(['init', '--bare', '-q', dir], { timeout });
    const allow = o.allowProtocol ?? 'always';
    const fetchArgs = ['-c', `protocol.allow=${allow === 'user' ? 'user' : 'never'}`, '-c', 'protocol.https.allow=always', 'fetch', '-q', '--depth=1', ...(withBlobs ? [] : ['--filter=blob:none']), '--no-tags', '--', (o.remoteUrl ?? defaultUrl)(repo), sha];
    await git(fetchArgs, { cwd: dir, timeout });
    const spec = skillPath === '' || skillPath === '.' ? `${sha}^{tree}` : `${sha}:${skillPath.replace(/\/+$/, '')}`;
    const treeSha = (await git(['rev-parse', '--verify', spec], { cwd: dir, timeout })).toString('utf8').trim();
    if (!/^[0-9a-f]{40}$/.test(treeSha)) throw new Error('no tree');
    if (!withBlobs) return { treeSha, files: [] };
    const listing = (await git(['ls-tree', '-r', '-l', '-z', treeSha], { cwd: dir, timeout })).toString('utf8').split('\0').filter(Boolean);
    const limits = skillLimits();
    if (listing.length > limits.files) throw new Error('too many files');
    const files: RemoteFile[] = [];
    let total = 0;
    for (const row of listing) {
      const m = /^(\d+) (blob|commit) ([0-9a-f]{40})\s+(\d+|-)\t(.+)$/.exec(row);
      if (!m || m[2] !== 'blob') continue; // submodules are not followed
      const size = Number(m[4]);
      total += size;
      if (overLimit(limits, 0, total, { path: m[5]!, size })) throw new Error('too large');
      files.push({ path: m[5]!, content: await git(['cat-file', 'blob', m[3]!], { cwd: dir, timeout, maxBuffer: limits.fileBytes + 1024 }) });
    }
    return { treeSha, files };
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
}
