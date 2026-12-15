import fs from 'node:fs';
import path from 'node:path';
import { spawn, execFileSync, type ChildProcess } from 'node:child_process';
import { createHash, randomBytes, timingSafeEqual } from 'node:crypto';
import { createRequire } from 'node:module';
import { Client } from 'eve/client';
import { config } from '../config.ts';
import { ownChild, processTable, type Proc, type ProcTable } from '../shutdown.ts';
import net from 'node:net';
import { eveModelSettings, type EveModelSettings } from './settings.ts';

/**
 * The eve orchestrator's process (eve-agent/): built when its source is newer than its build, started on demand by the
 * first eve Workspace agent, restarted when the model settings change, stopped with the server. One process serves
 * every Workspace; a session's Workspace is part of its identity (eve-agent/agent/channels/eve.ts).
 *
 * Security, matching `http/guard.ts` (this process can run shell commands through shephrd's `run_command`, and reads
 * files on the host):
 * - It binds 127.0.0.1 only, on `SHEPHRD_EVE_PORT` (4847): never another interface. Its port is not the LAN listener's.
 * - A fresh random secret per start. eve accepts only `Authorization: Bearer <secret>` (no localDev, no anonymous);
 *   eve's calls back to shephrd carry it as `X-Shephrd-Eve`, checked by `checkSecret` on the routes only eve uses.
 * - Its environment is built here, not inherited: no Anthropic/OpenAI keys or tokens of the server leak into it. The
 *   model key it needs (`SHEPHRD_EVE_API_KEY`) is passed explicitly and never logged.
 * - Clients (the Mac app, the iPhone, anything on the API) never talk to eve: they use shephrd's routes, behind the
 *   guard, and the server relays. eve's own HTTP API is an internal detail.
 *
 * Its durable session store is eve's local world, `eve-agent/.eve/.workflow-data` (gitignored). Only one eve process may
 * use it at a time: don't run `eve dev` in eve-agent/ while the server runs it. Output goes to `<dataDir>/eve.log`.
 */

export const EVE_DIR = path.resolve(import.meta.dirname, '../../../eve-agent');

function evePort(env: NodeJS.ProcessEnv = process.env): number {
  const p = Number(env.SHEPHRD_EVE_PORT ?? 4847);
  return Number.isInteger(p) && p > 0 && p < 65536 && p !== config.port ? p : 4847;
}

/** The `eve` CLI's entry script, resolved from eve-agent/'s own dependencies. */
function eveBin(): string {
  const require = createRequire(path.join(EVE_DIR, 'package.json'));
  const pkgPath = require.resolve('eve/package.json');
  const pkg = JSON.parse(fs.readFileSync(pkgPath, 'utf8')) as { bin?: string | Record<string, string> };
  const bin = typeof pkg.bin === 'string' ? pkg.bin : pkg.bin?.eve;
  if (!bin) throw new Error('eve has no CLI entry in its package.json');
  return path.resolve(path.dirname(pkgPath), bin);
}

/**
 * Newest mtime under the app's source (agent/, package.json): a build older than it is rebuilt. Directories count too:
 * removing a file changes no remaining file's mtime, only its folder's.
 */
function sourceMtime(dir: string): number {
  let newest = 0;
  const walk = (p: string) => {
    const st = fs.statSync(p);
    newest = Math.max(newest, st.mtimeMs);
    if (st.isDirectory()) for (const e of fs.readdirSync(p)) walk(path.join(p, e));
  };
  walk(path.join(dir, 'agent'));
  newest = Math.max(newest, fs.statSync(path.join(dir, 'package.json')).mtimeMs);
  return newest;
}

export function needsBuild(dir: string = EVE_DIR): boolean {
  const out = path.join(dir, '.output', 'server', 'index.mjs');
  try {
    return fs.statSync(out).mtimeMs < sourceMtime(dir);
  } catch {
    return true;
  }
}

/** The settings a running process was started with, as a key: a change restarts it. Hashed, so no key is held twice. */
export function settingsKey(s: EveModelSettings): string {
  return createHash('sha256').update(JSON.stringify(s)).digest('hex');
}

/** The eve process's whole environment: only what it needs. Pure, for tests. */
export function eveEnv(s: EveModelSettings, secret: string, env: NodeJS.ProcessEnv = process.env): Record<string, string> {
  const out: Record<string, string> = {
    NODE_ENV: 'production',
    SHEPHRD_PORT: String(config.port),
    SHEPHRD_EVE_SECRET: secret,
    SHEPHRD_EVE_BASE_URL: s.baseUrl,
    SHEPHRD_EVE_MODEL: s.model,
  };
  if (s.apiKey) out.SHEPHRD_EVE_API_KEY = s.apiKey;
  if (s.contextTokens) out.SHEPHRD_EVE_CONTEXT_TOKENS = s.contextTokens;
  for (const k of ['PATH', 'HOME', 'TMPDIR', 'LANG', 'USER', 'SHELL']) if (env[k]) out[k] = env[k]!;
  return out;
}

/**
 * This app's eve processes in `table` that aren't `keep`: the `eve start` launcher on our port and the built server it
 * runs (`.output/server/index.mjs` under `eveDir`), matched by command line only, so another checkout's eve is never
 * touched. A launcher stopped alone leaves its server holding the port; this finds both.
 */
export function staleEve(table: ProcTable, o: { eveDir: string; bin: string; port: number; keep?: ReadonlySet<number> }): Proc[] {
  const server = path.join(o.eveDir, '.output', 'server', 'index.mjs');
  const launcher = new RegExp(`(^|\\s)${o.bin.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}\\s+start\\b.*--port\\s+${o.port}(\\s|$)`);
  return [...table.values()].filter(
    (p) => p.pid !== process.pid && !o.keep?.has(p.pid) && (launcher.test(p.command) || p.command.split(/\s+/).includes(server)),
  );
}

/** Whether something accepts connections on 127.0.0.1:`port`. */
function portBusy(port: number): Promise<boolean> {
  return new Promise((resolve) => {
    const sock = net.connect({ host: '127.0.0.1', port });
    sock.setTimeout(1000);
    sock.once('connect', () => (sock.destroy(), resolve(true)));
    sock.once('error', () => resolve(false));
    sock.once('timeout', () => (sock.destroy(), resolve(false)));
  });
}

/** SIGTERM (or `sig`) to the group `pid` leads, else to `pid` alone. Never throws. */
function signalTree(pid: number, sig: NodeJS.Signals = 'SIGTERM') {
  try {
    process.kill(-pid, sig);
  } catch {
    try {
      process.kill(pid, sig);
    } catch {
      // gone
    }
  }
}

export class EveRuntime {
  private child: ChildProcess | null = null;
  private starting: Promise<void> | null = null;
  private ready = false;
  private secret = '';
  private key = '';
  private readonly exitListeners = new Set<(reason: string) => void>();
  readonly port = evePort();

  /** True when `header` is this run's secret. False whenever eve isn't running: a stale secret never matches. */
  checkSecret(header: unknown): boolean {
    if (!this.secret || typeof header !== 'string') return false;
    const a = Buffer.from(header);
    const b = Buffer.from(this.secret);
    return a.length === b.length && timingSafeEqual(a, b);
  }

  /** Running and healthy: reads may go to it now. */
  get running(): boolean {
    return this.ready && !!this.child;
  }

  /** Called when the eve process exits on its own (a crash, or a restart for new settings). */
  onExit(fn: (reason: string) => void): () => void {
    this.exitListeners.add(fn);
    return () => this.exitListeners.delete(fn);
  }

  /** The process, running with the current settings and answering its health check. Builds first when needed. */
  ensure(): Promise<void> {
    const settings = eveModelSettings();
    if (!settings.apiKey) return Promise.reject(new Error('No model key for eve: set SUBQ_API_KEY (or SHEPHRD_EVE_API_KEY) in the env file'));
    const key = settingsKey(settings);
    if (this.child && this.key === key && this.starting) return this.starting;
    if (this.child && this.key !== key) this.stop('the model settings changed');
    this.key = key;
    this.starting = this.launch(settings).catch((err) => {
      this.stop((err as Error).message);
      throw err;
    });
    return this.starting;
  }

  /** A client for one Workspace's sessions: the run's bearer plus the Workspace header eve scopes everything by. */
  client(workspaceId: string): Client {
    const secret = this.secret;
    return new Client({
      baseUrl: `http://127.0.0.1:${this.port}`,
      auth: { bearer: () => secret },
      headers: { 'x-shephrd-workspace': workspaceId },
    });
  }

  stop(reason = 'stopped') {
    const child = this.child;
    this.child = null;
    this.starting = null;
    this.ready = false;
    this.secret = '';
    if (child && child.exitCode === null) {
      child.removeAllListeners('exit');
      // The launcher (`eve start`) runs the built server as its own child; SIGTERM to the launcher alone left that
      // server holding the port, so every later start failed with EADDRINUSE. Stop the whole group it leads.
      const pid = child.pid;
      if (pid) {
        signalTree(pid);
        setTimeout(() => signalTree(pid, 'SIGKILL'), 5000).unref();
      } else child.kill('SIGTERM');
      for (const fn of this.exitListeners) fn(reason);
    }
    try {
      fs.rmSync(this.pidFile());
    } catch {
      // none
    }
  }

  private pidFile() {
    return path.join(config.dataDir, 'eve.pid');
  }

  /**
   * Eve processes a previous run left behind (the server was killed, or an older server stopped only the launcher):
   * the pid file's group, then any of this app's eve processes by command line (`staleEve`). Then waits for the port.
   */
  private async reapStale() {
    try {
      const pid = Number(fs.readFileSync(this.pidFile(), 'utf8').trim());
      // Only a process whose command line is this app's eve start: never a pid the OS reused for something else.
      if (Number.isInteger(pid) && pid > 1 && execFileSync('ps', ['-p', String(pid), '-o', 'command='], { encoding: 'utf8' }).includes(' start')) signalTree(pid);
    } catch {
      // No pid file, or not running.
    }
    const find = () => {
      const table = processTable();
      return table ? staleEve(table, { eveDir: EVE_DIR, bin: eveBin(), port: this.port }) : [];
    };
    const stale = find();
    if (stale.length) console.error(`[eve] stopping a leftover eve: ${stale.map((p) => p.pid).join(', ')}`);
    for (const p of stale) signalTree(p.pid);
    for (let i = 0; i < 50 && (await portBusy(this.port)); i++) {
      if (i === 25) for (const p of find()) signalTree(p.pid, 'SIGKILL');
      await new Promise((r) => setTimeout(r, 200));
    }
    if (await portBusy(this.port)) throw new Error(`port ${this.port} is in use by something that isn't this app's eve; set SHEPHRD_EVE_PORT to another port`);
  }

  private async launch(settings: EveModelSettings): Promise<void> {
    await this.reapStale();
    if (needsBuild()) await this.run(['build'], 'build');
    this.secret = randomBytes(32).toString('base64url');
    fs.mkdirSync(config.dataDir, { recursive: true });
    const log = fs.openSync(path.join(config.dataDir, 'eve.log'), 'a', 0o600);
    const child = ownChild(spawn(process.execPath, [eveBin(), 'start', '--host', '127.0.0.1', '--port', String(this.port)], {
      cwd: EVE_DIR,
      env: eveEnv(settings, this.secret),
      stdio: ['ignore', log, log],
      // Its own process group, so `stop` reaches the server the launcher starts.
      detached: true,
    }));
    fs.closeSync(log);
    this.child = child;
    if (child.pid) fs.writeFileSync(this.pidFile(), String(child.pid), { mode: 0o600 });
    child.once('exit', (code, signal) => {
      if (this.child !== child) return;
      this.child = null;
      this.starting = null;
      this.ready = false;
      this.secret = '';
      const reason = `eve exited (${signal ?? code})`;
      console.error(`[eve] ${reason}; see ${path.join(config.dataDir, 'eve.log')}`);
      for (const fn of this.exitListeners) fn(reason);
    });
    await this.waitHealthy(child);
    this.ready = true;
  }

  /** One `eve` CLI run to completion (the build), output to the log. */
  private run(args: string[], what: string): Promise<void> {
    return new Promise((resolve, reject) => {
      const log = fs.openSync(path.join(config.dataDir, 'eve.log'), 'a', 0o600);
      const p = ownChild(spawn(process.execPath, [eveBin(), ...args], { cwd: EVE_DIR, env: eveEnv(eveModelSettings(), 'build'), stdio: ['ignore', log, log] }));
      fs.closeSync(log);
      p.once('error', reject);
      p.once('exit', (code) => (code === 0 ? resolve() : reject(new Error(`eve ${what} failed (exit ${code}); see ${path.join(config.dataDir, 'eve.log')}`))));
    });
  }

  private async waitHealthy(child: ChildProcess, timeoutMs = 90_000): Promise<void> {
    const deadline = Date.now() + timeoutMs;
    while (Date.now() < deadline) {
      if (child.exitCode !== null || this.child !== child) throw new Error(`eve exited while starting; see ${path.join(config.dataDir, 'eve.log')}`);
      try {
        const res = await fetch(`http://127.0.0.1:${this.port}/eve/v1/health`, { signal: AbortSignal.timeout(2000) });
        if (res.ok) return;
      } catch {
        // Not up yet.
      }
      await new Promise((r) => setTimeout(r, 300));
    }
    throw new Error(`eve did not answer its health check within ${Math.round(timeoutMs / 1000)}s`);
  }
}

/** A read of what eve can't answer right now (not running): the tracker retries quietly on its next poll. */
export class EveNotRunning extends Error {
  readonly quiet = true;
  constructor() {
    super('eve is not running');
  }
}

/** The one runtime of this server. */
export const eveRuntime = new EveRuntime();
process.once('exit', () => eveRuntime.stop('the server stopped'));

/**
 * One eve session's stream from `startIndex` to its current tail (transcripts/eve.ts `EveStreamReader`). Reads only
 * while eve runs: the chat poll never starts it (opening the chat does, `routes.ts`).
 */
export async function* readEveSession(sessionId: string, workspaceId: string, startIndex: number) {
  if (!eveRuntime.running) throw new EveNotRunning();
  yield* eveRuntime.client(workspaceId).sessions.attach(sessionId).stream({ follow: false, startIndex, reconnect: false });
}
