import { execFile } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import type { GithubCloneJob } from '@shephrd/shared';
import { SEARCH_PATH } from '../pa/acpx.ts';
import { redact } from '../redact.ts';
import { RootError, cloneRepo, type CloneOptions } from '../workspaces/open.ts';
import { GithubError, parseFullName } from './gh.ts';

/**
 * "Add from GitHub" (`POST /api/github/clone`): clone `owner/repo` into the code folder and open it as a Workspace. The
 * folder is `<codeDir>/<repo>`; one that already holds this repo is reused, one that holds anything else moves the clone
 * to `<repo>-2`, `-3`… The clone itself is `workspaces/open.ts` `cloneRepo`, the code `POST /api/workspaces` clones with:
 * isolated git config, no hooks, the destination reserved, a partial clone removed. Here it also gets `gh` as the
 * credential helper for github.com, its progress read, and its failures explained.
 */

/** `git -C dir <args>` → its output, or null when it fails. */
const git = (dir: string, ...args: string[]) =>
  new Promise<string | null>((resolve) => {
    execFile('git', ['-C', dir, ...args], { timeout: 5000, env: { ...process.env, PATH: SEARCH_PATH } }, (err, stdout) => resolve(err ? null : stdout.trim()));
  });

/**
 * Whether the folder's clone finished (a server that died mid-clone leaves half of one). git writes the index last. A
 * clone of a repo with no commits has none: git ends that one by setting the unborn branch's upstream, with no refs. A
 * half clone of a repo with commits never looks like that: its refs are written before its branch's upstream is.
 */
async function finishedClone(dir: string): Promise<boolean> {
  const has = (p: string) => !!fs.lstatSync(path.join(dir, '.git', p), { throwIfNoEntry: false });
  if (!fs.lstatSync(path.join(dir, '.git')).isDirectory()) return false;
  if (has('index')) return true;
  const branch = await git(dir, 'symbolic-ref', '--short', 'HEAD');
  if (!branch || (await git(dir, 'config', '--local', '--get', `branch.${branch}.remote`)) !== 'origin') return false;
  return (await git(dir, 'for-each-ref', '--count=1')) === '';
}

/** `owner/repo` (lower case) of the folder's GitHub `origin`, or null when it isn't a finished clone of one. */
export async function originOf(dir: string): Promise<string | null> {
  if (!(await finishedClone(dir).catch(() => false))) return null;
  const url = await git(dir, 'remote', 'get-url', 'origin');
  const m = /^(?:https:\/\/(?:[^/@]*@)?github\.com\/|ssh:\/\/git@(?:ssh\.)?github\.com(?::\d+)?\/|git@github\.com:)([^/]+\/[^/]+?)(?:\.git)?\/?$/i.exec(url ?? '');
  return m && parseFullName(m[1]) ? m[1]!.toLowerCase() : null;
}

/**
 * Where `fullName` goes in `codeDir`: the first of `<name>`, `<name>-2`… that is free (`reuse: false`) or already a
 * checkout of the same repo (`reuse: true`). `origin` is injectable for tests.
 */
export async function destinationFor(codeDir: string, fullName: string, origin: (dir: string) => Promise<string | null> = originOf): Promise<{ dest: string; reuse: boolean }> {
  const parsed = parseFullName(fullName);
  if (!parsed) throw new GithubError(400, 'That isn’t a GitHub repo name.');
  const want = fullName.toLowerCase();
  for (let n = 1; n < 100; n++) {
    const dest = path.join(codeDir, n === 1 ? parsed.name : `${parsed.name}-${n}`);
    if (path.dirname(dest) !== codeDir) throw new GithubError(400, 'That repo name resolves outside the code folder.');
    if (!fs.lstatSync(dest, { throwIfNoEntry: false })) return { dest, reuse: false };
    if ((await origin(dest)) === want) return { dest, reuse: true };
  }
  throw new GithubError(409, `Too many folders named ${parsed.name} in the code folder.`);
}

/** git's `--progress` output → the latest phase and an overall percent (receive 0–80, deltas 80–95, checkout 95–100). */
export function readProgress(text: string): { phase: string; percent: number } | null {
  const lines = text.split(/[\r\n]+/).reverse();
  for (const line of lines) {
    const m = /^(?:remote:\s*)?([A-Za-z ]+?):\s+(\d{1,3})%/.exec(line.trim());
    if (!m) continue;
    const step = m[1]!.toLowerCase();
    const p = Math.min(100, Number(m[2]));
    if (step.startsWith('receiving')) return { phase: 'Downloading', percent: Math.round(p * 0.8) };
    if (step.startsWith('resolving')) return { phase: 'Unpacking', percent: Math.round(80 + p * 0.15) };
    if (step.startsWith('updating files') || step.startsWith('checking out')) return { phase: 'Checking out files', percent: Math.round(95 + p * 0.05) };
    if (step.startsWith('counting') || step.startsWith('compressing') || step.startsWith('enumerating')) return { phase: 'Preparing', percent: 0 };
  }
  return null;
}

/** A failed clone's stderr in plain English. The raw text is only logged, redacted. */
export function cloneError(raw: string, fullName: string): string {
  // git quotes the URL and the folder; a repo named `sso` or `access-denied` must not read as the reason.
  const stderr = raw.replaceAll(/'[^'\r\n]*'/g, "''");
  if (/no space left on device|disk quota/i.test(stderr)) return 'The disk is full. Free up some space and try again.';
  if (/^(?:remote|ERROR):.*(?:SAML SSO|SAML enforcement|single sign-on)/im.test(stderr)) return `${fullName.split('/')[0]} uses single sign-on. Authorize the GitHub CLI for it on GitHub, then try again.`;
  if (/host key verification failed/i.test(stderr)) return 'SSH doesn’t know github.com’s host key yet. Run ssh -T git@github.com once in a terminal, then try again.';
  if (/permission denied \(publickey/i.test(stderr)) return 'GitHub refused the SSH key here. Add the key to your GitHub account, or run gh config set git_protocol https, then try again.';
  // Before the network check: git says "unable to access" for a 403 too.
  if (/repository (?:'' )?not found|could not read username|authentication failed|invalid username or token|returned error: 40[134]|access denied/i.test(stderr)) {
    return `GitHub wouldn’t let this login clone ${fullName}. Check that your GitHub account can see it.`;
  }
  if (/timed out$/i.test(stderr.trim()) && !/connect/i.test(stderr)) return `Cloning ${fullName} took too long. Check your connection and try again.`;
  if (/could not resolve host|unable to access|failed to connect|network is unreachable|timed out|connection (?:refused|reset)|early EOF|RPC failed/i.test(stderr)) {
    return 'Couldn’t reach GitHub. Check your internet connection and try again.';
  }
  if (/could not create (?:work tree|leading) dir|read-only file system|operation not permitted|permission denied/i.test(stderr)) return 'Shephrd couldn’t write to the code folder. Check its permissions.';
  return `Couldn’t clone ${fullName}. Try again in a moment.`;
}

export interface CloneDeps {
  /** The code folder's real path (made when missing); throws when it isn't usable. */
  codeDir: () => string;
  /** Open (or find open) a Workspace on `root` → its id. */
  open: (root: string) => Promise<string>;
  /** The Workspace open now that has `owner/repo`, wherever its folder is: it is the answer, and nothing is cloned. */
  openRepo?: (fullName: string) => Promise<{ workspaceId: string; root: string } | null>;
  /** The URL `owner/repo` clones from (gh.ts `Gh.cloneUrl`). */
  url: (fullName: string) => Promise<string>;
  /** Absolute path of `gh`, or null when it isn't installed. */
  gh: () => string | null;
  /** `cloneRepo`, without the parts tests inject. */
  clone?: (url: string, parent: string, opts: CloneOptions) => Promise<string>;
  origin?: (dir: string) => Promise<string | null>;
  now?: () => number;
  /** Kill a clone that runs longer than this (default 15 min). */
  timeoutMs?: number;
  /** Called once a job finishes, either way. */
  onSettled?: (job: GithubCloneJob) => void;
  log?: (line: string) => void;
}

const KEEP_MS = 30 * 60_000;

/** The clone jobs, in memory: they only matter while the sheet that started one is polling it. */
export class Clones {
  private jobs = new Map<string, GithubCloneJob>();
  private deps: CloneDeps;

  constructor(deps: CloneDeps) {
    this.deps = deps;
  }

  get(id: string): GithubCloneJob | null {
    return this.jobs.get(id) ?? null;
  }

  /** Starts a job (or returns the running one for the same repo). Throws `GithubError` for a bad name or folder. */
  start(fullNameInput: unknown): GithubCloneJob {
    const parsed = parseFullName(fullNameInput);
    if (!parsed) throw new GithubError(400, 'That isn’t a GitHub repo name.');
    // `checkRepoUrl` and `cloneRepo` refuse these folder names; say so in words that fit the picker.
    if (/^[.-]/.test(parsed.name)) throw new GithubError(400, 'A repo whose name starts with a dot or a dash can’t be added here. Clone it yourself, then open the folder.');
    const fullName = `${parsed.owner}/${parsed.name}`;
    this.prune();
    for (const j of this.jobs.values()) {
      if (j.fullName.toLowerCase() === fullName.toLowerCase() && (j.state === 'cloning' || j.state === 'opening')) return j;
    }
    let codeDir: string;
    try {
      codeDir = this.deps.codeDir();
    } catch (err) {
      throw new GithubError(500, (err as Error).message || 'The code folder isn’t usable.');
    }
    const now = this.deps.now ?? Date.now;
    const job: GithubCloneJob = { id: randomUUID(), fullName, state: 'cloning', phase: null, percent: 0, dest: path.join(codeDir, parsed.name), reused: false, workspaceId: null, error: null, startedAt: now() };
    this.jobs.set(job.id, job);
    void this.run(job, codeDir).catch((err) => {
      this.deps.log?.(`[github] clone ${job.fullName} failed: ${redact((err as Error).message)}`);
      this.fail(job, err instanceof GithubError || err instanceof RootError ? err.message : `Couldn’t clone ${job.fullName}. Try again in a moment.`);
    });
    return job;
  }

  private fail(job: GithubCloneJob, message: string) {
    job.state = 'failed';
    job.error = message;
    this.deps.onSettled?.(job);
  }

  private async run(job: GithubCloneJob, codeDir: string) {
    const here = await this.deps.openRepo?.(job.fullName);
    if (here) {
      Object.assign(job, { state: 'done', percent: 100, dest: here.root, reused: true, workspaceId: here.workspaceId });
      this.deps.onSettled?.(job);
      return;
    }
    for (let tries = 1; ; tries++) {
      const { dest, reuse } = await destinationFor(codeDir, job.fullName, this.deps.origin);
      job.dest = dest;
      job.reused = reuse;
      if (reuse) break;
      try {
        await this.cloneIt(job, codeDir);
        break;
      } catch (err) {
        // Someone took that folder since (a same-named repo of another owner, cloning too): pick the next one.
        if (!(err instanceof RootError && err.status === 409) || tries >= 5) throw err;
      }
    }
    job.state = 'opening';
    job.phase = null;
    job.percent = 100;
    try {
      job.workspaceId = await this.deps.open(job.dest);
    } catch (err) {
      this.deps.log?.(`[github] open ${job.dest} failed: ${redact((err as Error).message)}`);
      const why = err instanceof RootError ? err.message : 'Open that folder by path to retry.';
      return this.fail(job, `${job.reused ? 'Found the repo in' : 'Cloned to'} ${job.dest}, but the Workspace didn’t open. ${why}`);
    }
    job.state = 'done';
    this.deps.onSettled?.(job);
  }

  private async cloneIt(job: GithubCloneJob, codeDir: string) {
    const clone = this.deps.clone ?? ((url, parent, opts) => cloneRepo(url, parent, undefined, undefined, opts));
    let tail = '';
    job.dest = await clone(await this.deps.url(job.fullName), codeDir, {
      folder: path.basename(job.dest),
      gh: this.deps.gh() ?? undefined,
      timeoutMs: this.deps.timeoutMs ?? 15 * 60_000,
      onProgress: (text) => {
        tail = (tail + text).slice(-4000);
        const p = readProgress(tail);
        if (!p) return;
        job.phase = p.phase;
        job.percent = Math.max(job.percent ?? 0, p.percent);
      },
      explain: (stderr) => {
        this.deps.log?.(`[github] clone ${job.fullName} failed: ${redact(stderr.trim().split(/[\r\n]+/).slice(-3).join(' | '))}`);
        return cloneError(stderr, job.fullName);
      },
    });
  }

  private prune() {
    const now = (this.deps.now ?? Date.now)();
    for (const [id, j] of this.jobs) if ((j.state === 'done' || j.state === 'failed') && now - j.startedAt > KEEP_MS) this.jobs.delete(id);
  }
}
