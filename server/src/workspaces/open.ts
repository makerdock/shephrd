import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFile, type ExecFileOptions } from 'node:child_process';
import { promisify } from 'node:util';
import type { DatabaseSync } from 'node:sqlite';
import type { DuplicateRepoError, KnownWorkspace, OpenWorkspaceResult } from '@shephrd/shared';
import { duplicateMessage, expandHome, findDuplicateRepo, findOpenOrigin, type DuplicateRepo, type LiveWorkspace } from './repo-identity.ts';

/**
 * Opening a Workspace for a repo on this Mac (`POST /api/workspaces`) and the repos it could reopen
 * (`GET /api/workspaces/known`). Both are reachable from a paired phone (server/src/lan/app.ts), so the path a client
 * sends is checked strictly before herdr sees it: no `..`, resolved through symlinks, strictly inside the home
 * directory, an existing git repo's main checkout, and not already open. URL requests first clone into a new folder.
 */

export class RootError extends Error {
  status: number;
  workspaceId?: string;
  /** Another live Workspace is on this repo (`workspaceId` is that one): packages/shared `DuplicateRepoError`. */
  code?: DuplicateRepoError['code'];
  constructor(status: number, message: string, workspaceId?: string) {
    super(message);
    this.status = status;
    this.workspaceId = workspaceId;
  }
}

/** Deliberately narrow network-only URLs: never local paths, remote helpers, options or URL credentials. */
export function checkRepoUrl(input: unknown): { url: string; name: string } {
  const invalid = () => new RootError(400, 'repoUrl must be an HTTPS or SSH git URL with a repository name.');
  if (typeof input !== 'string') throw invalid();
  const raw = input.trim();
  if (!raw || raw.length > 2048 || /[\s\x00-\x1f\x7f\\%?#]/.test(raw) || /^(file|ext|git|http|ftp):/i.test(raw)) throw invalid();
  const scp = raw.includes('://') ? null : /^([a-zA-Z0-9_][a-zA-Z0-9_.-]*@)?([a-zA-Z0-9][a-zA-Z0-9.-]*):([a-zA-Z0-9_./-]+)$/.exec(raw);
  let url: URL;
  try {
    url = new URL(scp ? `ssh://${scp[1] ?? ''}${scp[2]}/${scp[3]}` : raw);
  } catch { throw invalid(); }
  if (!['https:', 'ssh:'].includes(url.protocol) || !/^[a-zA-Z0-9][a-zA-Z0-9.-]*$/.test(url.hostname) || url.password ||
      (url.protocol === 'https:' && url.username) ||
      (url.username && !/^[a-zA-Z0-9_][a-zA-Z0-9_.-]*$/.test(url.username))) throw invalid();
  // Check before URL's dot-segment normalisation. The restricted alphabet also excludes shell syntax in SSH paths.
  const repoPath = scp ? scp[3]! : raw.replace(/^[a-z]+:\/\/[^/]+\//i, '');
  const segments = repoPath.replace(/\/$/, '').split('/');
  if (!segments.length || segments.some((s) => !/^[a-zA-Z0-9_.-]+$/.test(s) || s === '.' || s === '..' || s.startsWith('-'))) throw invalid();
  const name = segments.at(-1)!.replace(/\.git$/, '');
  if (!name || name === '.' || name === '..' || name.startsWith('.')) throw invalid();
  return { url: scp ? raw.replace(/\/$/, '') : url.href.replace(/\/$/, ''), name };
}

export function checkCloneParent(input: unknown, home = os.homedir()): string {
  if (typeof input !== 'string' || !input.trim() || input.length > 1024 || input.includes('\0')) {
    throw new RootError(400, 'parentDir must be an absolute folder path.');
  }
  const raw = input.trim();
  if (!path.isAbsolute(raw) || raw.split(/[\\/]+/).includes('..')) {
    throw new RootError(400, 'parentDir must be an absolute path without ..');
  }
  const parent = real(raw);
  if (!parent) throw new RootError(404, 'The parent folder does not exist. Choose an existing folder.');
  const realHome = real(home) ?? path.resolve(home);
  if (parent !== realHome && !parent.startsWith(realHome + path.sep)) {
    throw new RootError(403, 'Choose a parent folder inside your home folder.');
  }
  if (!fs.statSync(parent).isDirectory()) throw new RootError(400, 'parentDir is not a folder.');
  return parent;
}

const runGit = promisify(execFile);

/** Runs git; `onStderr` sees its progress as it is written. Rejects with execFile's error (its `stderr` included). */
export type GitRunner = (args: string[], options: ExecFileOptions, onStderr?: (text: string) => void) => Promise<unknown>;

const defaultGit: GitRunner = (args, options, onStderr) => {
  const running = runGit('git', args, options);
  if (onStderr) running.child.stderr?.on('data', (chunk) => onStderr(String(chunk)));
  return running;
};

/** What the GitHub picker (github/clone.ts) adds to a clone. Every part is optional; without them nothing changes. */
export interface CloneOptions {
  /** The new folder's name in the parent (default: the repository's). */
  folder?: string;
  /** Absolute path of `gh`: it answers git's credential request for https://github.com, and for no other host. */
  gh?: string;
  /** git's `--progress` output as it is written. */
  onProgress?: (text: string) => void;
  /** Why the clone failed, in plain English, from git's stderr. Default: the generic message. */
  explain?: (stderr: string) => string;
  /** Default five minutes. */
  timeoutMs?: number;
}

/**
 * `-c` flags that let git ask `gh` for the GitHub login. The clone's git reads no user or system config, so it never sees
 * the helper `gh auth setup-git` installs. Only github.com over HTTPS gets one, and the token goes from `gh` to git over
 * a pipe: never in argv, the URL, the environment or the new checkout's config.
 */
export function ghCredentialArgs(gh: string): string[] {
  if (!path.isAbsolute(gh)) throw new RootError(500, 'The GitHub CLI path must be absolute.');
  return ['-c', 'credential.helper=', '-c', `credential.https://github.com.helper=!'${gh.replaceAll("'", `'\\''`)}' auth git-credential`];
}

/** Clone untrusted data without templates, hooks, submodules, config-provided filters or remote helpers. */
export async function cloneRepo(repoUrl: unknown, parentDir: unknown, home = os.homedir(),
  run: GitRunner = defaultGit, opts: CloneOptions = {},
): Promise<string> {
  const { url, name } = checkRepoUrl(repoUrl);
  const parent = checkCloneParent(parentDir, home);
  const folder = opts.folder ?? name;
  if (!/^[a-zA-Z0-9_][a-zA-Z0-9_.-]*$/.test(folder)) throw new RootError(400, 'That is not a usable folder name.');
  const root = path.join(parent, folder);
  try {
    // Atomic reservation: even an empty directory or dangling symlink is a conflict; concurrent clones cannot share it.
    fs.mkdirSync(root);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'EEXIST') throw new RootError(409, `A folder already exists at ${root}. Open it by path or choose another parent folder.`);
    throw new RootError(400, 'Cannot create a folder in parentDir. Check its permissions.');
  }
  const created = fs.lstatSync(root);
  try {
    const env = Object.fromEntries(Object.entries(process.env).filter(([key]) => !key.startsWith('GIT_')));
    await run([
      '-c', 'core.hooksPath=/dev/null', '-c', 'protocol.allow=never',
      '-c', 'protocol.https.allow=always', '-c', 'protocol.ssh.allow=always',
      '-c', 'http.followRedirects=false',
      ...(opts.gh ? ghCredentialArgs(opts.gh) : []),
      'clone', ...(opts.onProgress ? ['--progress'] : []), '--template=', '--no-recurse-submodules', '--', url, root,
    ], {
      // A long clone's progress output can pass 1 MB, and execFile kills git at maxBuffer.
      cwd: parent, timeout: opts.timeoutMs ?? 300_000, maxBuffer: (opts.onProgress ? 16 : 1) * 1024 * 1024,
      env: { ...env, GIT_CONFIG_NOSYSTEM: '1', GIT_CONFIG_GLOBAL: '/dev/null', GIT_TERMINAL_PROMPT: '0',
        GIT_SSH_COMMAND: 'ssh -oBatchMode=yes -oStrictHostKeyChecking=yes' },
    }, opts.onProgress);
    return checkRoot(root, { home, open: [] });
  } catch (error) {
    // Remove only the directory we reserved. Never delete a pre-existing or replaced destination.
    const current = fs.lstatSync(root, { throwIfNoEntry: false });
    if (current?.dev === created.dev && current?.ino === created.ino) fs.rmSync(root, { recursive: true, force: true });
    if (opts.explain) {
      const failed = error as { stderr?: unknown; killed?: boolean; message?: string };
      throw new RootError(502, opts.explain(failed.killed ? 'timed out' : String(failed.stderr || failed.message || '')));
    }
    throw new RootError(502, 'Could not clone the repository. Check the URL, network and SSH access, then try again.');
  }
}

/** Whether git would ask `gh` for this URL's login: github.com over HTTPS. Anything else (SSH, other hosts) never gets it. */
export function isGithubHttps(url: string): boolean {
  try {
    const u = new URL(url);
    return u.protocol === 'https:' && u.hostname.toLowerCase() === 'github.com';
  } catch { return false; }
}

/** A failed github.com clone with no usable login, in plain words. Never repeats git's text: it can hold the URL. */
export function githubCloneError(stderr: string): string {
  // git quotes the URL and the folder; a repo named `access-denied` must not read as the reason.
  const text = stderr.replaceAll(/'[^'\r\n]*'/g, "''");
  if (/repository (?:'' )?not found|could not read username|authentication failed|invalid username or token|returned error: 40[134]|access denied/i.test(text)) {
    // GitHub answers "not found" for a private repo this login can't read and for a mistyped URL alike.
    return 'GitHub wouldn’t let this login clone that repository. Check the URL, connect GitHub (gh auth login), or add it from the GitHub picker.';
  }
  return 'Could not clone the repository. Check the URL, network and SSH access, then try again.';
}

/**
 * Who may clone a pasted URL with the Mac's GitHub login: the user at the Mac (no LAN device) and a full-scope device.
 * A phone-scope device gets null, so its URL clone stays anonymous: `POST /api/workspaces` is on the phone's allowlist
 * (lan/app.ts), and with the login a paired phone could make the Mac clone any private repo the token can read, past
 * the "only repos this login lists" check of `POST /github/clone` (github/routes.ts).
 */
export function ghForCaller(device: { scope?: string } | undefined, gh: () => string | null): (() => string | null) | null {
  return !device || device.scope === 'full' ? gh : null;
}

/** Both HTTP request forms finish in Fleet.openWorkspace, preserving discovery and the workspace.created hook. */
export async function openWorkspaceRequest(
  body: unknown,
  open: (root: unknown, opts?: { allowDuplicateRepo?: boolean }) => Promise<OpenWorkspaceResult>,
  clone: typeof cloneRepo = cloneRepo,
  /**
   * Resolves the absolute path of `gh` (null when it isn't installed). Null, the default, means this caller's clone
   * never uses the GitHub login (`ghForCaller`): it runs exactly as before, anonymous over HTTPS.
   */
  gh: (() => string | null) | null = null,
  /** The Workspaces open now: a URL whose repo one of them has is refused before it is cloned. */
  live: LiveWorkspace[] = [],
): Promise<OpenWorkspaceResult> {
  const request = body && typeof body === 'object' && !Array.isArray(body) ? body as Record<string, unknown> : null;
  const opts = { allowDuplicateRepo: request?.allowDuplicateRepo === true };
  if (request && ('repoUrl' in request || 'parentDir' in request)) {
    if ('root' in request) throw new RootError(400, 'Send root or repoUrl and parentDir, not both.');
    // A private repo only clones with the GitHub login: give github.com HTTPS URLs `gh` as their credential helper.
    const { url } = checkRepoUrl(request.repoUrl);
    const github = gh !== null && isGithubHttps(url);
    // Before the clone: a refusal leaves no folder behind, so "Open anyway" can send the same URL and parent again.
    const dup = opts.allowDuplicateRepo ? null : await findOpenOrigin(url, live);
    if (dup) throw duplicateError(dup);
    const root = await clone(request.repoUrl, request.parentDir, undefined, undefined,
      github ? { gh: gh() ?? undefined, explain: githubCloneError } : {});
    try { return await open(root, opts); }
    catch { throw new RootError(502, `Cloned to ${root}, but could not open the Workspace. Open that folder by path to retry.`); }
  }
  return open(request?.root, opts);
}

export interface RootCheckOptions {
  home?: string;
  /** Roots of the Workspaces open now, with their ids. */
  open: { id: string; root: string | null }[];
}

function real(p: string): string | null {
  try {
    return fs.realpathSync(p);
  } catch {
    return null;
  }
}

function duplicateError(dup: DuplicateRepo, code: DuplicateRepoError['code'] = 'duplicate_repo'): RootError {
  const err = new RootError(409, duplicateMessage(dup), dup.workspace.id);
  err.code = code;
  return err;
}

/**
 * Refuses a second Workspace on a repo that has one (same git root, or same origin remote: another clone, or a subfolder).
 * Run on a path before it is opened; `allowDuplicateRepo` is the user's explicit "Open anyway". Only live Workspaces count,
 * and nothing is changed. Throws `RootError` 409 `code` with the existing Workspace's id, its name and path in the message.
 */
export async function checkDuplicateRepo(input: unknown, live: LiveWorkspace[], allow = false, code: DuplicateRepoError['code'] = 'duplicate_repo'): Promise<void> {
  if (allow || typeof input !== 'string' || !input.trim() || input.includes('\0')) return;
  const dup = await findDuplicateRepo(expandHome(input), live);
  if (dup) throw duplicateError(dup, code);
}

/** The checked real path for `input`, or a `RootError` (400 bad input, 403 outside home, 404 missing, 409 open). */
export function checkRoot(input: unknown, opts: RootCheckOptions): string {
  const home = opts.home ?? os.homedir();
  if (typeof input !== 'string') throw new RootError(400, 'root must be a path');
  const raw = input.trim();
  if (!raw || raw.length > 1024 || raw.includes('\0')) throw new RootError(400, 'root must be a path');
  // Checked on the raw input: expanding `~/` with `path.join` would normalise a `..` away before it was seen.
  if (raw.split(/[\\/]+/).includes('..')) throw new RootError(400, 'root must not contain ..');
  const expanded = raw === '~' ? home : raw.startsWith('~/') ? path.join(home, raw.slice(2)) : raw;
  if (!path.isAbsolute(expanded)) throw new RootError(400, 'root must be an absolute path or start with ~/');

  const realHome = real(home) ?? path.resolve(home);
  const root = real(expanded);
  if (!root) throw new RootError(404, `No folder at ${raw}. Shephrd opens existing repos; it doesn't clone or create them.`);
  if (!root.startsWith(realHome + path.sep)) throw new RootError(403, 'Only repos inside your home folder can be opened.');
  if (!fs.statSync(root).isDirectory()) throw new RootError(400, `${raw} is not a folder`);
  const git = path.join(root, '.git');
  let gitStat: fs.Stats | null = null;
  try {
    gitStat = fs.lstatSync(git);
  } catch {
    // not a repo
  }
  if (!gitStat) throw new RootError(422, `${raw} is not a git repo (no .git). Shephrd doesn't create repos.`);
  if (!gitStat.isDirectory()) throw new RootError(422, `${raw} is a git worktree; open its main checkout instead.`);

  for (const ws of opts.open) {
    if (ws.root && (ws.root === root || real(ws.root) === root)) throw new RootError(409, 'That repo is already open.', ws.id);
  }
  return root;
}

/**
 * Repos a Workspace agent has run in (`workspace_agents`, newest first) that have no Workspace open now and still pass
 * `checkRoot`, one entry per root.
 */
export function knownRoots(db: DatabaseSync, opts: RootCheckOptions & { name?: (root: string) => string | null }): KnownWorkspace[] {
  const rows = db
    .prepare(`SELECT root, MAX(updated_at) AS at FROM workspace_agents GROUP BY root ORDER BY at DESC`)
    .all() as { root: string; at: number }[];
  const out: KnownWorkspace[] = [];
  for (const row of rows) {
    let root: string;
    try {
      root = checkRoot(row.root, opts);
    } catch {
      continue;
    }
    if (out.some((k) => k.root === root)) continue;
    out.push({ root, name: opts.name?.(root) ?? path.basename(root), lastSeenAt: row.at });
  }
  return out;
}
