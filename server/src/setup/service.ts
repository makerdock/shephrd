import { type ChildProcessWithoutNullStreams, spawn } from 'node:child_process';
import os from 'node:os';
import type { HarnessSettings, SetupLogin, SetupStatus, SetupTool, TabAgentKind } from '@shephrd/shared';
import { redact } from '../redact.ts';
import { readHarnessSettings, writeHarnessSettings } from '../settings.ts';
import { ownChild } from '../shutdown.ts';
import { findBin, setupEnv } from './exec.ts';
import { type Runner, SETUP_TOOLS, type SetupToolSpec, type SignIn, setupRun } from './tools.ts';

/**
 * Server setup (docs/API.md "Server setup"): what `GET /api/setup` says, and the one action behind each tool's button:
 * install it when it is missing, then sign it in. The CLI runs the sign-in; Shephrd passes on the page and code it
 * prints, and holds no token. One job per tool; a cancel or a new start replaces it, so a late finish changes nothing.
 */

export class SetupError extends Error {
  readonly status: number;
  constructor(status: number, message: string) {
    super(redact(message));
    this.status = status;
  }
}

const LOGIN_MS = 15 * 60_000;
const CODE_WAIT_MS = 30_000;
/** A check runs several CLIs, one of them over the network; the app polls while a job runs. */
const CACHE_MS = 10_000;

type Child = Pick<ChildProcessWithoutNullStreams, 'stdout' | 'stderr' | 'stdin' | 'on' | 'kill'>;

export interface SetupDeps {
  tools: readonly SetupToolSpec[];
  find: (name: string) => string | null;
  run: Runner;
  spawn: (bin: string, args: string[], strip?: string[]) => Child;
  now: () => number;
  settings: { read: () => HarnessSettings; write: (s: HarnessSettings) => void };
}

interface Job {
  phase: 'installing' | 'signing-in';
  abort: AbortController;
  child: Child | null;
  login: SetupLogin | null;
}

interface Probe {
  installed: boolean;
  version: string | null;
  signIn: SignIn;
}

export class Setup {
  private readonly deps: SetupDeps;
  private readonly jobs = new Map<string, Job>();
  private readonly errors = new Map<string, string>();
  private readonly probes = new Map<string, { at: number; probe: Promise<Probe> }>();

  constructor(deps: Partial<SetupDeps> = {}) {
    this.deps = {
      tools: SETUP_TOOLS,
      find: findBin,
      run: setupRun,
      spawn: (bin, args, strip) => ownChild(spawn(bin, args, { stdio: 'pipe', env: setupEnv(strip), cwd: os.homedir() })),
      now: Date.now,
      settings: { read: readHarnessSettings, write: (v) => writeHarnessSettings(v) },
      ...deps,
    };
  }

  async status(): Promise<SetupStatus> {
    const tools = await Promise.all(this.deps.tools.map((t) => this.tool(t)));
    const ready = (kind: SetupTool['kind']) => tools.some((t) => t.kind === kind && t.ready);
    return { ready: ready('github') && ready('harness'), tools };
  }

  /** Answers at once; poll `status` for the sign-in page, then the account. A running job is left alone. */
  async start(id: string): Promise<SetupStatus> {
    const spec = this.spec(id);
    if (!spec.install) throw new SetupError(400, `Shephrd can't install ${spec.name}.`);
    if (!this.jobs.has(id)) {
      const job: Job = { phase: spec.login && this.deps.find(id) ? 'signing-in' : 'installing', abort: new AbortController(), child: null, login: null };
      // Set before anything is awaited, so two clicks share one job.
      this.jobs.set(id, job);
      this.errors.delete(id);
      void this.work(spec, job)
        .catch((err: Error) => {
          if (this.jobs.get(id) === job) this.errors.set(id, redact(err.message).slice(0, 400));
        })
        .finally(() => {
          this.probes.delete(id);
          if (this.jobs.get(id) === job) this.jobs.delete(id);
        });
    }
    return this.status();
  }

  /** Install a tool that has no sign-in when it is missing (server start). A failure is that tool's `error` in `status`. */
  async ensure(id: string): Promise<void> {
    const spec = this.spec(id);
    if (!spec.login && !(await this.probe(spec)).installed) await this.start(id);
  }

  async cancel(id: string): Promise<SetupStatus> {
    this.spec(id);
    const job = this.jobs.get(id);
    this.jobs.delete(id);
    this.errors.delete(id);
    this.probes.delete(id);
    job?.abort.abort();
    job?.child?.kill('SIGTERM');
    return this.status();
  }

  /** The code a `paste` page showed, straight to the CLI's stdin: never argv, never kept, never logged. */
  async code(id: string, code: unknown): Promise<SetupStatus> {
    this.spec(id);
    const job = this.jobs.get(id);
    if (!job?.child || !job.login?.paste) throw new SetupError(409, 'That sign-in is no longer waiting. Start it again.');
    const text = typeof code === 'string' ? code.trim() : '';
    // One line of visible ASCII: nothing else can reach the CLI's prompt.
    if (!/^[\x21-\x7e]{1,2000}$/.test(text)) throw new SetupError(400, 'Paste the whole code the sign-in page shows.');
    job.child.stdin.write(`${text}\n`);
    return this.status();
  }

  private spec(id: string): SetupToolSpec {
    const spec = this.deps.tools.find((t) => t.id === id);
    if (!spec) throw new SetupError(404, 'No such tool.');
    return spec;
  }

  private async tool(spec: SetupToolSpec): Promise<SetupTool> {
    const { installed, version, signIn } = await this.probe(spec);
    const job = this.jobs.get(spec.id);
    return {
      id: spec.id,
      name: spec.name,
      kind: spec.kind,
      installed,
      version,
      signedIn: installed ? signIn.signedIn : false,
      account: signIn.account,
      ready: installed && signIn.signedIn !== false,
      canStart: !!spec.install,
      phase: job?.phase ?? null,
      login: job?.login ?? null,
      error: this.errors.get(spec.id) ?? (job ? null : (signIn.note ?? null)),
    };
  }

  private probe(spec: SetupToolSpec): Promise<Probe> {
    const hit = this.probes.get(spec.id);
    if (hit && this.deps.now() - hit.at < CACHE_MS) return hit.probe;
    const probe = this.ask(spec);
    this.probes.set(spec.id, { at: this.deps.now(), probe });
    return probe;
  }

  private async ask(spec: SetupToolSpec): Promise<Probe> {
    const bin = this.deps.find(spec.id);
    if (!bin) return { installed: false, version: null, signIn: { signedIn: false, account: null } };
    const [v, signIn] = await Promise.all([
      this.deps.run(bin, ['--version'], { timeoutMs: 10_000 }),
      spec.check(bin, this.deps.run).catch((): SignIn => ({ signedIn: null, account: null })),
    ]);
    // A command that can't even say its version (a dangling link, the wrong architecture) isn't installed.
    if (v.code !== 0 && !v.timedOut) return { installed: false, version: null, signIn: { signedIn: false, account: null } };
    return { installed: true, version: /\d+\.\d+[\w.-]*/.exec(v.stdout)?.[0] ?? null, signIn };
  }

  private async work(spec: SetupToolSpec, job: Job): Promise<void> {
    const before = await this.ask(spec);
    if (!before.installed) {
      job.phase = 'installing';
      await spec.install!(job.abort.signal);
      job.abort.signal.throwIfAborted();
      this.probes.delete(spec.id);
      // A sign-in from before was still there.
      if ((await this.ask(spec)).signIn.signedIn) return this.usePrimary(spec);
    }
    const bin = this.deps.find(spec.id);
    if (!bin) throw new Error(`${spec.name} was installed, but its command isn't on this server's PATH.`);
    if (!spec.login) return;
    job.abort.signal.throwIfAborted();
    job.phase = 'signing-in';
    await this.signIn(spec, bin, job);
    job.abort.signal.throwIfAborted();
    await spec.login.after?.(bin, this.deps.run);
    this.probes.delete(spec.id);
    await this.usePrimary(spec);
  }

  /** A level whose primary harness can't run here (Claude Code is the default) would fail every start: the new one takes it. */
  private async usePrimary(spec: SetupToolSpec): Promise<void> {
    if (spec.kind !== 'harness') return;
    const { tools } = await this.status();
    const usable = (kind: TabAgentKind) => tools.some((t) => t.id === kind && t.ready);
    const mine = spec.id as TabAgentKind;
    if (!usable(mine)) return;
    const now = this.deps.settings.read();
    const next = { orchestrator: usable(now.orchestrator) ? now.orchestrator : mine, worker: usable(now.worker) ? now.worker : mine };
    if (next.orchestrator !== now.orchestrator || next.worker !== now.worker) this.deps.settings.write(next);
  }

  private signIn(spec: SetupToolSpec, bin: string, job: Job): Promise<void> {
    const login = spec.login!;
    return new Promise((resolve, reject) => {
      const child = this.deps.spawn(bin, login.args, login.strip);
      job.child = child;
      let text = '';
      const stop = (message: string) => {
        child.kill('SIGTERM');
        finish(new Error(message));
      };
      const codeTimer = setTimeout(() => stop(`${spec.name} printed no sign-in page. Try again.`), CODE_WAIT_MS);
      const timer = setTimeout(() => stop('The sign-in expired. Try again.'), LOGIN_MS);
      timer.unref?.();
      const finish = (err?: Error) => {
        clearTimeout(codeTimer);
        clearTimeout(timer);
        job.child = null;
        job.login = null;
        if (err) reject(err);
        else resolve();
      };
      const read = (d: string) => {
        text = (text + d).slice(-8000);
        if (!job.login && (job.login = login.parse(text))) clearTimeout(codeTimer);
      };
      child.stdout.setEncoding('utf8').on('data', read);
      child.stderr.setEncoding('utf8').on('data', read);
      child.stdin.on('error', () => {}); // it exited before the code was written
      child.on('error', (err: Error) => finish(new Error(`Couldn't run ${spec.name}: ${err.message}`)));
      // Its output isn't quoted: it can hold the pasted code.
      child.on('close', (code: number | null) => finish(code === 0 ? undefined : new Error(`The ${spec.name} sign-in didn't finish. Try again.`)));
    });
  }
}

export const setup = new Setup();
