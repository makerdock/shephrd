import { execFile } from 'node:child_process';
import type { MigrationProblem } from '@shephrd/shared';
import { SEARCH_PATH } from '../pa/acpx.ts';
import { redact } from '../redact.ts';

/**
 * git as a move runs it: no user or system config (both machines must compute the same trees), no hooks, no background
 * maintenance, no prompt, and no optional lock, so reading a checkout never rewrites its index.
 */

export interface GitRun {
  ok: boolean;
  out: string;
  err: string;
  code: number | null;
}

export interface GitOptions {
  env?: Record<string, string>;
  input?: string;
  timeout?: number;
  signal?: AbortSignal;
  /** Keep the user's own config (their credential helper): the source asking its remote. */
  ownConfig?: boolean;
}

export const HARDENED = ['-c', 'core.hooksPath=/dev/null', '-c', 'core.fsmonitor=false', '-c', 'gc.auto=0', '-c', 'maintenance.auto=false', '-c', 'core.quotePath=false', '-c', 'protocol.ext.allow=never'];

export function git(cwd: string, args: string[], opts: GitOptions = {}): Promise<GitRun> {
  const base = Object.fromEntries(Object.entries(process.env).filter(([k]) => !k.startsWith('GIT_')));
  const env = {
    ...base, PATH: SEARCH_PATH, LC_ALL: 'C', GIT_TERMINAL_PROMPT: '0', GIT_ASKPASS: 'echo', SSH_ASKPASS: 'echo', GIT_OPTIONAL_LOCKS: '0',
    GIT_SSH_COMMAND: 'ssh -oBatchMode=yes', ...(opts.ownConfig ? {} : { GIT_CONFIG_NOSYSTEM: '1', GIT_CONFIG_GLOBAL: '/dev/null' }), ...opts.env,
  };
  return new Promise((resolve) => {
    const child = execFile('git', ['-C', cwd, ...HARDENED, ...args], { env, timeout: opts.timeout ?? 120_000, maxBuffer: 512 * 1024 * 1024, signal: opts.signal }, (error, stdout, stderr) =>
      resolve({ ok: !error, out: stdout, err: (error?.killed ? 'timed out' : stderr || error?.message || '').trim(), code: error ? (typeof error.code === 'number' ? error.code : null) : 0 }));
    child.stdin?.on('error', () => {});
    child.stdin?.end(opts.input ?? '');
  });
}

/** Several objects' contents in one process, in the order asked. Null for one that isn't there. */
export async function readBlobs(cwd: string, ids: string[]): Promise<(Buffer | null)[]> {
  if (!ids.length) return [];
  const env = { ...Object.fromEntries(Object.entries(process.env).filter(([k]) => !k.startsWith('GIT_'))), PATH: SEARCH_PATH, GIT_CONFIG_NOSYSTEM: '1', GIT_CONFIG_GLOBAL: '/dev/null' };
  const out = await new Promise<Buffer>((resolve, reject) => {
    const child = execFile('git', ['-C', cwd, ...HARDENED, 'cat-file', '--batch'], { env, encoding: 'buffer', maxBuffer: 512 * 1024 * 1024, timeout: 600_000 }, (err, stdout) => (err ? reject(new MoveProblem('internal', 'Git failed while reading files.')) : resolve(stdout)));
    child.stdin?.on('error', () => {});
    child.stdin?.end(`${ids.join('\n')}\n`);
  });
  const found: (Buffer | null)[] = [];
  for (let at = 0; at < out.length && found.length < ids.length; ) {
    const end = out.indexOf(10, at);
    const size = /^[0-9a-f]+ blob (\d+)$/.exec(out.toString('latin1', at, end))?.[1];
    at = end + 1;
    if (size === undefined) {
      found.push(null);
      continue;
    }
    found.push(out.subarray(at, at + Number(size)));
    at += Number(size) + 1;
  }
  return found;
}

/** Something that stops an export or a job, in one plain sentence, with how it is shown. */
export class MoveProblem extends Error {
  code: MigrationProblem['code'];
  command: string | null;
  constructor(code: MigrationProblem['code'], message: string, command: string | null = null) {
    super(redact(message));
    this.code = code;
    this.command = command;
  }
  get problem(): MigrationProblem {
    return { code: this.code, message: this.message, command: this.command };
  }
}

const NO_SPACE = /no space left on device|disk quota exceeded|ENOSPC/i;
export const isNoSpace = (err: unknown): boolean => (err as NodeJS.ErrnoException)?.code === 'ENOSPC' || NO_SPACE.test(String((err as Error)?.message ?? err));

const lastLine = (s: string) => s.split('\n').map((l) => l.trim()).filter(Boolean).pop()?.replace(/^(?:fatal|error): /, '') ?? 'unknown error';

/** `git`'s output, or a `MoveProblem` saying what it was for. */
export async function must(cwd: string, args: string[], what: string, opts: GitOptions & { code?: MigrationProblem['code'] } = {}): Promise<string> {
  const r = await git(cwd, args, opts);
  if (r.ok) return r.out;
  opts.signal?.throwIfAborted();
  if (NO_SPACE.test(r.err)) throw new MoveProblem('disk', `The disk filled up while ${what}.`);
  throw new MoveProblem(opts.code ?? 'internal', `Git failed while ${what}: ${lastLine(r.err)}`);
}

/** A ref's (or any revision's) full id, or null. */
export async function resolve(cwd: string, rev: string, env?: Record<string, string>): Promise<string | null> {
  const r = await git(cwd, ['rev-parse', '--verify', '--quiet', '--end-of-options', rev], { env });
  return r.ok && r.out.trim() ? r.out.trim() : null;
}

export interface WorktreeEntry {
  path: string;
  head: string | null;
  /** Short branch name; null when detached. */
  branch: string | null;
  /** Its folder is gone. */
  missing: boolean;
  bare: boolean;
}

/** The checkout first, then its linked worktrees. */
export async function worktreesOf(root: string): Promise<WorktreeEntry[]> {
  const out = await must(root, ['worktree', 'list', '--porcelain', '-z'], 'listing the worktrees');
  return out.split('\0\0').filter(Boolean).map((block) => {
    const field = (k: string) => block.split('\0').find((l) => l === k || l.startsWith(`${k} `))?.slice(k.length + 1);
    const head = field('HEAD') ?? null;
    return { path: field('worktree')!, head: head && !/^0+$/.test(head) ? head : null, branch: field('branch')?.replace(/^refs\/heads\//, '') ?? null, missing: field('prunable') !== undefined, bare: field('bare') !== undefined };
  });
}

/** Branch → commit. */
export async function branchesOf(root: string): Promise<Map<string, string>> {
  const out = await must(root, ['for-each-ref', '--format=%(objectname) %(refname)', 'refs/heads/'], 'listing the branches');
  return new Map(out.split('\n').filter(Boolean).map((l) => [l.slice(l.indexOf(' ') + 1 + 'refs/heads/'.length), l.slice(0, l.indexOf(' '))]));
}

/** Newest first. */
export async function stashesOf(root: string): Promise<{ position: number; commit: string; message: string }[]> {
  if (!(await resolve(root, 'refs/stash'))) return [];
  const out = await must(root, ['log', '-g', '-z', '--format=%H%x1f%gs', 'refs/stash', '--'], 'listing the stashes');
  return out.split('\0').filter(Boolean).map((l, position) => ({ position, commit: l.slice(0, l.indexOf('\x1f')).trim(), message: l.slice(l.indexOf('\x1f') + 1) }));
}
