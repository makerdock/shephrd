import fs from 'node:fs';
import path from 'node:path';
import type { RepoIdentity } from '@shephrd/shared';
import { cloneError, destinationFor, originOf, readProgress } from '../github/clone.ts';
import { GithubError } from '../github/gh.ts';
import { cloneRepo, ghCredentialArgs, RootError, type CloneOptions } from '../workspaces/open.ts';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { git, MoveProblem } from './git.ts';
import type { Checkout, Claim } from './jobs.ts';

/** The repo's checkout on this machine: the one it already has, fetched; else a clone made with this machine's own login. */

export interface CheckoutDeps {
  /** Folders that may hold the repo already: open Workspaces first, then known ones. */
  candidates: () => string[];
  identity: (root: string) => Promise<RepoIdentity | null>;
  codeDir: () => string;
  /** Whether this machine's `gh` is signed in. Throws `GithubError` when GitHub didn't answer. */
  login: () => Promise<'signed-in' | 'signed-out' | 'no-gh'>;
  /** This machine's name, as the Mac shows it: messages name it rather than saying "this machine". Default "this machine". */
  machine?: () => string;
  url: (fullName: string) => Promise<string>;
  gh: () => string | null;
  /** `cloneRepo` (tests: a local remote). `made` is called once the new folder is there, before git fills it. */
  clone?: (url: string, parent: string, opts: CloneOptions, signal: AbortSignal, made: () => void) => Promise<string>;
  /** `owner/repo` of a finished clone (default `originOf`). */
  origin?: (dir: string) => Promise<string | null>;
}

const run = promisify(execFile);
const defaultClone: NonNullable<CheckoutDeps['clone']> = (url, parent, opts, signal, made) =>
  cloneRepo(url, parent, undefined, (args, options, onStderr) => {
    made();
    const running = run('git', args, { ...options, signal });
    if (onStderr) running.child.stderr?.on('data', (chunk) => onStderr(String(chunk)));
    return running;
  }, opts);

/** Git's complaint about GitHub as a job's problem. */
function remoteProblem(stderr: string, fullName: string): MoveProblem {
  const message = cloneError(stderr, fullName);
  if (/^The disk is full/.test(message)) return new MoveProblem('disk', message);
  if (/wouldn’t let this login|single sign-on|refused the SSH key|host key/.test(message)) return new MoveProblem('auth', message);
  return new MoveProblem(/took too long|Couldn’t reach GitHub/.test(message) ? 'network' : 'internal', message);
}

export async function checkoutOf(deps: CheckoutDeps, repo: RepoIdentity, o: { claimed: Claim | null; claim: (c: Claim | null) => void; signal: AbortSignal; progress: (f: number) => void }): Promise<Checkout> {
  const fullName = `${repo.owner}/${repo.repo}`;
  const origin = deps.origin ?? originOf;
  if (o.claimed && isOurs(o.claimed)) {
    if ((await origin(o.claimed.dir)) === fullName) return { root: fs.realpathSync(o.claimed.dir), fresh: true };
    await dropHalfClone(o.claimed, repo, deps);
  }
  for (const root of deps.candidates()) {
    const st = fs.lstatSync(path.join(root, '.git'), { throwIfNoEntry: false });
    if (st?.isDirectory() && (await deps.identity(root))?.key === repo.key) return { root: await fetched(root, fullName, deps, o.signal), fresh: false };
  }
  let codeDir: string;
  try {
    codeDir = deps.codeDir();
  } catch (err) {
    throw new MoveProblem('internal', (err as Error).message || 'The code folder isn’t usable.');
  }
  for (let tries = 1; ; tries++) {
    const { dest, reuse } = await destinationFor(codeDir, fullName, origin);
    if (reuse) return { root: await fetched(dest, fullName, deps, o.signal), fresh: false };
    await checkLogin(deps);
    o.claim({ dir: dest, made: null });
    try {
      let raw = '';
      let tail = '';
      let problem: MoveProblem | null = null;
      const clone = deps.clone ?? defaultClone;
      const root = await clone(await deps.url(fullName), codeDir, {
        folder: path.basename(dest),
        gh: deps.gh() ?? undefined,
        timeoutMs: 60 * 60_000,
        onProgress: (text) => {
          tail = (tail + text).slice(-4000);
          const p = readProgress(tail);
          if (p) o.progress(p.percent / 100);
        },
        explain: (stderr) => {
          raw = stderr;
          problem = remoteProblem(raw, fullName);
          return problem.message;
        },
      }, o.signal, () => o.claim({ dir: dest, made: stamp(dest) })).catch((err: unknown) => {
        o.signal.throwIfAborted();
        throw problem ?? err;
      });
      return { root, fresh: true };
    } catch (err) {
      // It left nothing behind, so whatever is there later is not this job's.
      if (!fs.lstatSync(dest, { throwIfNoEntry: false }) || (err instanceof RootError && err.status === 409)) o.claim(null);
      // Someone took that folder since: the next name.
      if (err instanceof RootError && err.status === 409 && tries < 5) continue;
      if (err instanceof RootError) throw new MoveProblem('internal', err.message);
      throw err;
    }
  }
}

const on = (deps: CheckoutDeps) => deps.machine?.() || 'this machine';

async function checkLogin(deps: CheckoutDeps) {
  let status: Awaited<ReturnType<CheckoutDeps['login']>>;
  try {
    status = await deps.login();
  } catch (err) {
    if (err instanceof GithubError) throw new MoveProblem('network', err.message);
    throw err;
  }
  if (status === 'no-gh') throw new MoveProblem('auth', `The GitHub CLI isn’t installed on ${on(deps)}. Install it and sign in, then go on.`, process.platform === 'darwin' ? 'brew install gh && gh auth login' : 'sudo apt install gh && gh auth login');
  if (status === 'signed-out') throw new MoveProblem('auth', `GitHub isn’t signed in on ${on(deps)}. Sign in, then go on.`, 'gh auth login');
}

/** Only remote-tracking refs change: nothing is merged, checked out, pruned or tagged. */
async function fetched(root: string, fullName: string, deps: CheckoutDeps, signal: AbortSignal): Promise<string> {
  const gh = deps.gh();
  const r = await git(root, [...(gh ? ghCredentialArgs(gh) : []), 'fetch', '--quiet', '--no-tags', '--no-prune', '--no-write-fetch-head', '--no-recurse-submodules', 'origin', '+refs/heads/*:refs/remotes/origin/*'], { timeout: 15 * 60_000, signal });
  signal.throwIfAborted();
  if (!r.ok) throw remoteProblem(r.err, fullName);
  return fs.realpathSync(root);
}

const stamp = (dir: string): Claim['made'] => {
  const st = fs.lstatSync(dir);
  return { dev: st.dev, ino: st.ino, birthtimeMs: st.birthtimeMs };
};

/** Whether the folder at the claim is the very one this job made. */
function isOurs(c: Claim): boolean {
  const st = fs.lstatSync(c.dir, { throwIfNoEntry: false });
  return !!c.made && !!st?.isDirectory() && st.dev === c.made.dev && st.ino === c.made.ino && st.birthtimeMs === c.made.birthtimeMs;
}

/**
 * The very folder an earlier try made, not a finished clone of the repo: that try's own half. One that has become
 * something else since (another repo, a finished checkout) stays.
 */
async function dropHalfClone(c: Claim, repo: RepoIdentity, deps: CheckoutDeps) {
  const { dir } = c;
  if (!fs.readdirSync(dir).length) return fs.rmdirSync(dir);
  const dot = fs.lstatSync(path.join(dir, '.git'), { throwIfNoEntry: false });
  // git writes the index last: with one, the clone finished and it isn't a half of anything.
  if (!dot?.isDirectory() || fs.existsSync(path.join(dir, '.git', 'index'))) return;
  const known = await deps.identity(dir);
  // Killed before it wrote its remote: git has made nothing but its own folder.
  if (known ? known.key !== repo.key : fs.readdirSync(dir).length !== 1) return;
  if (isOurs(c)) fs.rmSync(dir, { recursive: true, force: true });
}
