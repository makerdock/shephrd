import { createHash } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import type { UpdateChange, UpdateStatus, UpdateTarget } from '@shephrd/shared';
import { config } from '../config.ts';
import { redact } from '../redact.ts';
import { type RunResult, findBin, run } from '../setup/exec.ts';
import { git as gitRun, lastLine } from '../workspaces/sync.ts';

/**
 * Updates (docs/API.md "Updates"): the server's checkout against `origin/main`, and the Mac app's commit against it too.
 *
 * - **Server**: fast-forwards its own checkout (a detached HEAD or `main`, nothing uncommitted, nothing that isn't in
 *   main), `npm ci` when the lockfile changed, then exits: launchd or systemd starts the new code. A failed step puts the
 *   old commit back. It never merges, stashes or drops a commit.
 * - **App**: builds main's app in a worktree of its own (`<dataDir>/update/app`, so neither the checkout nor the running
 *   server moves); the app installs the result itself.
 */

export class UpdateError extends Error {
  readonly status: number;
  constructor(status: number, message: string) {
    super(redact(message));
    this.status = status;
  }
}

const MAIN = 'origin/main';
const STALE_MS = 30 * 60_000;
const FETCH_MS = 60_000;
const NPM_MS = 10 * 60_000;
const BUILD_MS = 30 * 60_000;
const SHA = /^[0-9a-f]{40}$/;
/** What a change has to touch to matter to each part. */
const PATHS = {
  server: ['server', 'packages', 'plugins', 'scripts', 'package.json', 'package-lock.json'],
  app: ['mac', 'assets'],
};

/** launchd or systemd started this very process, so exiting restarts it. Their variables leak into children: check the parent too. */
export function isSupervised(env: NodeJS.ProcessEnv = process.env, pid = process.pid, ppid = process.ppid, platform: string = process.platform): boolean {
  if (platform === 'darwin') return env.XPC_SERVICE_NAME === 'dev.shephrd.server' && ppid === 1;
  return env.SYSTEMD_EXEC_PID === String(pid);
}

export interface UpdateDeps {
  root: string;
  dataDir: string;
  platform: string;
  supervised: () => boolean;
  npm: (root: string) => Promise<RunResult>;
  bundle: (dir: string) => Promise<RunResult>;
  restart: () => void;
  now: () => number;
}

export class Updates {
  private readonly deps: UpdateDeps;
  /** The commit this process started from: the checkout can move under it. */
  private readonly started: Promise<string | null>;
  private checkedAt: number | null = null;
  private checking: Promise<void> | null = null;
  private running: UpdateStatus['running'] = null;
  private build: UpdateStatus['build'] = null;
  private error: string | null = null;

  constructor(deps: Partial<UpdateDeps> = {}) {
    this.deps = {
      root: path.resolve(import.meta.dirname, '../../..'),
      dataDir: config.dataDir,
      platform: process.platform,
      supervised: () => isSupervised(),
      // `--include=dev`: the server runs with NODE_ENV=production, and the checkout's lint needs them.
      npm: (root) => run(findBin('npm') ?? 'npm', ['ci', '--include=dev', '--no-audit', '--no-fund', '--loglevel=error'], { cwd: root, timeoutMs: NPM_MS }),
      bundle: (dir) => run('bash', [path.join(dir, 'mac/scripts/bundle.sh')], { cwd: dir, timeoutMs: BUILD_MS }),
      restart: () => void setTimeout(() => process.exit(0), 500),
      now: Date.now,
      ...deps,
    };
    this.started = this.rev('HEAD');
  }

  /** What is known now; a stale answer starts a fetch in the background. */
  async status(app?: unknown): Promise<UpdateStatus> {
    if (this.checkedAt === null || this.deps.now() - this.checkedAt > STALE_MS) void this.fetch();
    const main = await this.rev(MAIN);
    const [server, appTarget, latest] = await Promise.all([
      this.server(main),
      typeof app === 'string' && app ? this.app(app, main) : null,
      main ? this.log([main, '-1'], []).then((l) => l[0] ?? null) : null,
    ]);
    return { server, app: appTarget, latest, checkedAt: this.checkedAt, running: this.running, build: this.build, error: this.error };
  }

  async check(app?: unknown): Promise<UpdateStatus> {
    await this.fetch();
    return this.status(app);
  }

  /** Answers once it is under way; the server goes away when it is done. */
  async applyServer(app?: unknown): Promise<UpdateStatus> {
    await this.begin('server', async () => {
      await this.fetch();
      const main = await this.rev(MAIN);
      const t = await this.server(main);
      if (!main || !t.canApply) throw new UpdateError(409, t.blocked ?? 'There is nothing to update.');
      return async () => {
        await this.move(main);
        this.step('Restarting');
        this.deps.restart();
      };
    });
    return this.status(app);
  }

  async applyApp(app: unknown): Promise<UpdateStatus> {
    await this.begin('app', async () => {
      await this.fetch();
      const main = await this.rev(MAIN);
      const t = typeof app === 'string' ? await this.app(app, main) : null;
      if (!main || !t?.canApply) throw new UpdateError(409, t?.blocked ?? 'There is nothing to update.');
      return () => this.buildApp(main);
    });
    return this.status(app);
  }

  // ---- The two parts ------------------------------------------------------------------------------------------------

  private async server(main: string | null): Promise<UpdateTarget> {
    const started = await this.started;
    const t = await this.compare(started, main, PATHS.server);
    const head = await this.rev('HEAD');
    // The checkout moved on since this process started (a pull by hand): a restart is the update.
    const moved = !!head && !!started && head !== started;
    if (t.state !== 'available' && !(moved && t.state !== 'unknown')) return { ...t, canApply: false, blocked: null };
    if (!this.deps.supervised()) return { ...t, canApply: false, blocked: "This server wasn't started by launchd or systemd, so it can't restart itself. Update it where it runs." };
    const branch = (await this.git(['symbolic-ref', '--short', '-q', 'HEAD'])).out;
    if (branch && branch !== 'main') return { ...t, canApply: false, blocked: `Its checkout is on ${branch}, not main.` };
    if ((await this.git(['status', '--porcelain', '--untracked-files=no'])).out) return { ...t, canApply: false, blocked: 'Its checkout has uncommitted changes.' };
    if (head && main && (await this.compare(head, main, PATHS.server)).state === 'custom') return { ...t, canApply: false, blocked: "Its checkout has commits that aren't in main." };
    return { ...t, canApply: true, blocked: null };
  }

  private async app(commit: string, main: string | null): Promise<UpdateTarget> {
    const t = await this.compare(SHA.test(commit) ? commit : null, main, PATHS.app);
    if (commit.endsWith('-dirty')) t.state = 'custom';
    t.commit = commit.slice(0, 60);
    const mac = this.deps.platform === 'darwin';
    return { ...t, canApply: mac && t.state === 'available', blocked: !mac && t.state === 'available' ? 'The app can only be built on a Mac.' : null };
  }

  private async compare(commit: string | null, main: string | null, paths: string[]): Promise<UpdateTarget> {
    const t: UpdateTarget = { commit, state: 'unknown', changes: [], behind: 0, canApply: false, blocked: null };
    if (!commit || !main || !(await this.git(['cat-file', '-e', `${commit}^{commit}`])).ok) return t;
    if (commit === main) return { ...t, state: 'current' };
    const count = await this.git(['rev-list', '--count', `${commit}..${main}`, '--', ...paths]);
    const behind = Number(count.out) || 0;
    const changes = behind ? await this.log(['-20', `${commit}..${main}`], paths) : [];
    if (!(await this.included(commit, main))) return { ...t, state: 'custom', changes, behind };
    return { ...t, state: behind ? 'available' : 'current', changes, behind };
  }

  /** Everything in `commit` is in `main`: as an ancestor, or squashed (merging it would change nothing). */
  private async included(commit: string, main: string): Promise<boolean> {
    if ((await this.git(['merge-base', '--is-ancestor', commit, main])).ok) return true;
    const merged = await this.git(['merge-tree', '--write-tree', main, commit]);
    const tree = await this.git(['rev-parse', `${main}^{tree}`]);
    return merged.ok && tree.ok && merged.out.split('\n')[0] === tree.out;
  }

  // ---- Applying -----------------------------------------------------------------------------------------------------

  /** One at a time. `prepare` refuses synchronously to the caller; the work it returns runs on. */
  private async begin(target: 'server' | 'app', prepare: () => Promise<() => Promise<void>>): Promise<void> {
    if (this.running) throw new UpdateError(409, 'An update is already running.');
    this.running = { target, step: 'Checking' };
    this.error = null;
    let work: () => Promise<void>;
    try {
      work = await prepare();
    } catch (err) {
      this.running = null;
      throw err;
    }
    void work()
      .catch((err: Error) => void (this.error = redact(err.message).slice(0, 500)))
      .finally(() => (this.running = null));
  }

  private step(step: string) {
    if (this.running) this.running = { ...this.running, step };
  }

  private async move(main: string): Promise<void> {
    const before = await this.rev('HEAD');
    if (!before) throw new Error("Couldn't read the checkout's commit.");
    if (before === main) return;
    const lock = this.lockHash();
    this.step('Downloading');
    const branch = (await this.git(['symbolic-ref', '--short', '-q', 'HEAD'])).out;
    const go = branch ? await this.git(['merge', '--ff-only', '--quiet', main], FETCH_MS) : await this.git(['checkout', '--quiet', '--detach', main], FETCH_MS);
    if (!go.ok) throw new Error(`Couldn't move to main: ${lastLine(go.err)}`);
    if (this.lockHash() === lock) return;
    this.step('Installing dependencies');
    const npm = await this.deps.npm(this.deps.root);
    if (npm.code === 0) return;
    // Back to what runs now, so the next restart still works. `reset --keep` refuses rather than losing a local change.
    await this.git(branch ? ['reset', '--quiet', '--keep', before] : ['checkout', '--quiet', '--detach', before], FETCH_MS);
    const back = await this.deps.npm(this.deps.root);
    throw new Error(`Installing dependencies failed, so the update was undone${back.code === 0 ? '' : ' (reinstalling the old ones failed too: run npm ci in the checkout)'}: ${lastLine(npm.stderr || npm.stdout)}`);
  }

  private async buildApp(main: string): Promise<void> {
    const dir = path.join(this.deps.dataDir, 'update', 'app');
    this.step('Downloading');
    const add = fs.existsSync(path.join(dir, '.git'))
      ? await gitRun(dir, ['checkout', '--quiet', '--force', '--detach', main], FETCH_MS)
      : (await this.git(['worktree', 'prune']), await this.git(['worktree', 'add', '--quiet', '--force', '--detach', dir, main], FETCH_MS));
    if (!add.ok) throw new Error(`Couldn't check out main: ${lastLine(add.err)}`);
    this.step('Building the app');
    this.build = null;
    const built = await this.deps.bundle(dir);
    if (built.code !== 0) throw new Error(`The app didn't build${built.timedOut ? ' (timed out)' : ''}: ${(built.stderr || built.stdout).trim().split('\n').slice(-3).join(' ').slice(0, 300)}`);
    this.build = { commit: main, path: path.join(dir, 'mac/build/Shephrd.app') };
  }

  // ---- git ----------------------------------------------------------------------------------------------------------

  private git(args: string[], timeout?: number) {
    return gitRun(this.deps.root, args, timeout);
  }

  private async rev(ref: string): Promise<string | null> {
    const r = await this.git(['rev-parse', '--verify', '--quiet', `${ref}^{commit}`]);
    return r.ok && SHA.test(r.out) ? r.out : null;
  }

  private async log(args: string[], paths: string[]): Promise<UpdateChange[]> {
    const r = await this.git(['log', '--format=%H%x09%s', ...args, ...(paths.length ? ['--', ...paths] : [])]);
    if (!r.ok || !r.out) return [];
    return r.out.split('\n').map((l) => ({ commit: l.slice(0, 40), subject: redact(l.slice(41)) }));
  }

  private fetch(): Promise<void> {
    this.checking ??= (async () => {
      const r = await this.git(['fetch', '--quiet', '--no-tags', 'origin', '+refs/heads/main:refs/remotes/origin/main'], FETCH_MS);
      if (r.ok) {
        this.checkedAt = this.deps.now();
        if (this.error?.startsWith("Couldn't check")) this.error = null;
      } else if (!this.running || this.running.step === 'Checking') {
        this.error = redact(`Couldn't check for updates: ${lastLine(r.err)}`);
      }
    })().finally(() => (this.checking = null));
    return this.checking;
  }

  private lockHash(): string {
    try {
      return createHash('sha256').update(fs.readFileSync(path.join(this.deps.root, 'package-lock.json'))).digest('hex');
    } catch {
      return '';
    }
  }
}

export const updates = new Updates();
