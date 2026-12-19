/**
 * The Instabox provider, over the `instabox` CLI (signed in on this Mac) plus one REST call the CLI lacks (activity
 * leases). Flags and JSON shapes re-verified against CLI 0.8.805 (`VERIFIED_CLI`, 2026-12-19: `--help` of every command
 * below and the fixtures in `fixtures/instabox-0.8.805/`); earlier 0.8.338 (2026-11-23). See docs/plans/cloud-agents.md
 * "Best practices". `checkCli` re-proves the flags on the CLI actually chosen, before its first spawn.
 *
 * Secret hygiene: argv carries ids, names and flags only. Plain env goes in on stdin (`--env-file -`), scripts go in on
 * stdin (`exec --stdin -- bash -s`), Secrets are attached by name (`--secrets`), and `--no-vault` keeps personal Vault
 * items out. The lease call's credential (an `INSTABOX_API_KEY`, else the CLI's own sign-in) is read at call time and
 * never logged. Error text is redacted before it leaves this file.
 */
import { execFile, execFileSync, spawn } from 'node:child_process';
import fs from 'node:fs';
import { readFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { promisify } from 'node:util';
import { config } from '../config.ts';
import { type Box, type BoxProvider, type BoxState, BoxNameConflictError, type CreateBoxOptions, type ExecResult, isNameConflict } from './provider.ts';
import type { RelayProcess } from './channel.ts';
import { redact } from './secrets.ts';
import { keyValue, loginFileText } from '../secrets/registry.ts';
import { ownChild } from '../shutdown.ts';

/** Where Shephrd installs the CLI when the machine has none: its own npm prefix, off the user's PATH. */
const toolsDir = () => path.join(config.dataDir, 'tools', 'instabox');
/** The CLI version this file's flags and JSON shapes were last checked against. Other versions only warn. */
export const VERIFIED_CLI = '0.8.805';

const nativeName = (platform: string, arch: string) => `instabox-${platform}-${arch === 'x64' ? 'amd64' : arch}`;
/** The native build the npm package carries for this machine (run directly, so nothing depends on `node` being on PATH). */
export const bundledCli = (dir: string, platform: string = process.platform, arch: string = process.arch) =>
  path.join(dir, 'node_modules', 'instabox', 'cli', nativeName(platform, arch));

function runnable(file: string): boolean {
  try {
    fs.accessSync(file, fs.constants.X_OK);
    return fs.statSync(file).isFile();
  } catch {
    return false;
  }
}

/** Whether `file` (after symlinks) is a Node script: an `.mjs`, the `bin/` of an instabox package, or a `#!…node` shebang. */
function isNodeWrapper(real: string): boolean {
  if (real.endsWith('.mjs')) return true;
  const binDir = path.dirname(real);
  if (path.basename(binDir) === 'bin' && path.basename(path.dirname(binDir)) === 'instabox') return true;
  try {
    const fd = fs.openSync(real, 'r');
    try {
      const buf = Buffer.alloc(120);
      return /^#!.*\bnode\b/.test(buf.toString('utf8', 0, fs.readSync(fd, buf, 0, 120, 0)).split('\n')[0]!);
    } finally {
      fs.closeSync(fd);
    }
  } catch {
    return false;
  }
}

/**
 * When `file` is the npm package's Node wrapper (`<pkg>/bin/instabox.mjs`, or a symlink to it, which is what `npm i -g`
 * puts on PATH): `{native}` is the package's native build beside it (null when there is none for this machine). Null
 * when `file` is not a wrapper. The wrapper runs under `node`, and node itself parses `--env-file -` (Dec 18:
 * "node: -: not found"), so Shephrd never runs it.
 */
export function npmWrapper(file: string, platform: string = process.platform, arch: string = process.arch): { native: string | null } | null {
  let real: string;
  try {
    real = fs.realpathSync(file);
  } catch {
    return null;
  }
  if (!isNodeWrapper(real)) return null;
  const native = path.join(path.dirname(path.dirname(real)), 'cli', nativeName(platform, arch));
  return { native: runnable(native) ? fs.realpathSync(native) : null };
}

/** The native binary for a wrapper, or null: not a wrapper, or a package with no build for this machine. */
export const nativeFromWrapper = (file: string, platform: string = process.platform, arch: string = process.arch) => npmWrapper(file, platform, arch)?.native ?? null;

/**
 * Pick the CLI: `SHEPHRD_INSTABOX_BIN`, the user's own on PATH (an npm wrapper resolved to its native binary; a wrapper
 * with none is skipped and reported as `wrapper`), then the one Shephrd installed. `bin` is null when there is none.
 */
export function locateCli(searchPath: string = cliEnv().PATH, installed = bundledCli(toolsDir())): { bin: string | null; wrapper: string | null } {
  if (process.env.SHEPHRD_INSTABOX_BIN) return { bin: process.env.SHEPHRD_INSTABOX_BIN, wrapper: null };
  let wrapper: string | null = null;
  for (const dir of searchPath.split(path.delimiter)) {
    const candidate = dir && path.join(dir, 'instabox');
    if (!candidate || !runnable(candidate)) continue;
    const w = npmWrapper(candidate);
    if (!w) return { bin: candidate, wrapper };
    if (w.native) return { bin: w.native, wrapper };
    wrapper ??= candidate;
  }
  return { bin: runnable(installed) ? installed : null, wrapper };
}

export const findCli = (searchPath?: string, installed?: string): string | null => locateCli(searchPath, installed).bin;

export class CliMissingError extends Error {
  constructor() {
    super('The instabox CLI is not installed on this machine. Open Settings → Instabox and click Connect Instabox.');
  }
}

/**
 * Install the CLI from npm (its only source; npm checks the tarball's integrity) into Shephrd's data dir: no sudo, no
 * shell-profile edits, no package scripts. Throws when npm is missing or the download fails.
 */
export async function installCli(): Promise<void> {
  const dir = toolsDir();
  fs.mkdirSync(dir, { recursive: true });
  // npm sits beside the node this server runs on; launchd's PATH may name neither.
  const env = { ...process.env, PATH: `${path.dirname(process.execPath)}:${cliEnv().PATH}` };
  await promisify(execFile)('npm', ['install', '--prefix', dir, '--ignore-scripts', '--no-audit', '--no-fund', '--no-save', 'instabox@latest'], { cwd: dir, env, timeout: 5 * 60_000 });
  const bin = bundledCli(dir);
  if (fs.existsSync(bin)) fs.chmodSync(bin, 0o755);
  if (!runnable(bin)) throw new Error(`the instabox package has no build for ${process.platform} ${process.arch}`);
}

/** The chosen CLI cannot do what Shephrd needs; the message names the binary and the fix. */
export class CliUnsupportedError extends Error {}

/** Flags Shephrd passes, by subcommand. `checkCli` looks for each as an entry in that subcommand's `--help`. */
export const REQUIRED_FLAGS: Record<string, string[]> = {
  create: ['--env-file', '--no-vault', '--secrets', '--delete-after', '--ready-timeout', '--meta', '--auto-suspend', '--snapshot', '--template', '--vcpus', '--mem-mib', '--json'],
  exec: ['--stdin', '--json', '--timeout'],
  ls: ['--meta', '--json'],
  rm: ['--yes', '--json'],
  resume: ['--json'],
  'secrets set': ['--host', '--json'],
};

export interface CliCheck {
  bin: string;
  version: string | null;
  warnings: string[];
  /** Empty when the CLI can do everything Shephrd needs. */
  problems: string[];
}

/** `x.y.z` parts of a version, for comparing. */
const versionParts = (v: string) => v.split('.').map((n) => Number.parseInt(n, 10) || 0);
const cmpVersion = (a: string, b: string) => {
  const [x, y] = [versionParts(a), versionParts(b)];
  for (let i = 0; i < 3; i++) if ((x[i] ?? 0) !== (y[i] ?? 0)) return (x[i] ?? 0) - (y[i] ?? 0);
  return 0;
};

/**
 * Prove `bin` takes the flags Shephrd uses, without a network call or a box: its `--version`, and each subcommand's
 * `--help`. A different version only warns; a missing flag (or a binary that is a Node script) is a problem.
 */
export function checkCli(bin: string, run: (bin: string, args: string[]) => string = (b, a) => execFileSync(b, a, { encoding: 'utf8', timeout: 15_000, stdio: ['ignore', 'pipe', 'pipe'], env: cliEnv() })): CliCheck {
  const out: CliCheck = { bin, version: null, warnings: [], problems: [] };
  const fix = `Point PATH at the native binary (<instabox package>/cli/instabox-${process.platform}-${process.arch === 'x64' ? 'amd64' : process.arch}) or run: instabox update`;
  try {
    out.version = /^instabox (\d+\.\d+\.\d+)/m.exec(run(bin, ['--version']))?.[1] ?? null;
  } catch (err) {
    out.problems.push(`it did not run (${(err as Error).message.split('\n')[0]})`);
    return out;
  }
  if (!out.version) out.problems.push('--version did not print "instabox X.Y.Z"');
  else if (cmpVersion(out.version, VERIFIED_CLI) !== 0) out.warnings.push(`instabox ${out.version} is ${cmpVersion(out.version, VERIFIED_CLI) < 0 ? 'older' : 'newer'} than ${VERIFIED_CLI}, which Shephrd's flags were checked against`);
  for (const [cmd, flags] of Object.entries(REQUIRED_FLAGS)) {
    let help: string;
    try {
      help = run(bin, [...cmd.split(' '), '--help']);
    } catch (err) {
      out.problems.push(`\`${cmd} --help\` failed (${(err as Error).message.split('\n')[0]})`);
      continue;
    }
    const missing = flags.filter((f) => !new RegExp(`^\\s+${f}\\b`, 'm').test(help));
    if (missing.length) out.problems.push(`\`${cmd}\` has no ${missing.join(', ')}`);
  }
  if (out.problems.length) out.problems.push(fix);
  return out;
}

const checked = new Map<string, CliCheck>();
/** `checkCli` once per binary and mtime; `SHEPHRD_INSTABOX_BIN` is the operator's call and is not probed. */
export function checkedCli(bin: string, probe: typeof checkCli = checkCli): CliCheck | null {
  if (process.env.SHEPHRD_INSTABOX_BIN) return null;
  let key = bin;
  try {
    key = `${bin}@${fs.statSync(bin).mtimeMs}`;
  } catch {
    // Not a file (a bare name): checked by name.
  }
  let r = checked.get(key);
  if (!r) {
    r = probe(bin);
    checked.set(key, r);
    for (const w of r.warnings) console.warn(`[instabox] ${w}`);
  }
  return r;
}

function requireCli(): string {
  const { bin, wrapper } = locateCli();
  if (!bin && wrapper) throw new CliUnsupportedError(`The instabox on PATH (${wrapper}) is the npm Node wrapper and its package has no native binary for ${process.platform}-${process.arch === 'x64' ? 'amd64' : process.arch}; reinstall instabox or put the native binary on PATH`);
  if (!bin) throw new CliMissingError();
  const r = checkedCli(bin);
  if (r?.problems.length) throw new CliUnsupportedError(`The instabox CLI at ${bin}${r.version ? ` (${r.version})` : ''} can't be used by Shephrd: ${r.problems.join('; ')}`);
  return bin;
}

const API = process.env.INSTABOX_API_URL || 'https://api.instabox.sh';

export interface CliResult {
  code: number;
  stdout: string;
  stderr: string;
}

/** The CLI's environment: launchd's PATH lacks where npm and brew put it. */
const cliEnv = () => ({ ...process.env, INSTABOX_NO_UPDATE_CHECK: '1', PATH: `${process.env.PATH ?? ''}:/opt/homebrew/bin:/usr/local/bin:${path.join(os.homedir(), '.local/bin')}` });

/** A CLI process the caller reads as it runs (`login` prints a code, then waits for the user). */
export const spawnCli = (args: string[]) => ownChild(spawn(requireCli(), args, { stdio: ['ignore', 'pipe', 'pipe'], env: cliEnv() }));

/** Run the CLI with argv (no shell) and optional stdin. Times out by killing it. */
export function runCli(args: string[], opts: { stdin?: string; timeoutMs?: number } = {}): Promise<CliResult> {
  return new Promise((resolve, reject) => {
    const bin = requireCli();
    const child = ownChild(spawn(bin, args, { stdio: ['pipe', 'pipe', 'pipe'], env: cliEnv() }));
    let stdout = '';
    let stderr = '';
    child.stdout.setEncoding('utf8').on('data', (d) => (stdout += d));
    child.stderr.setEncoding('utf8').on('data', (d) => (stderr += d));
    const timer = setTimeout(() => child.kill('SIGTERM'), opts.timeoutMs ?? 120_000);
    child.on('error', (err) => {
      clearTimeout(timer);
      reject(new Error(`couldn't run ${bin}: ${err.message}`));
    });
    child.on('close', (code) => {
      clearTimeout(timer);
      resolve({ code: code ?? 1, stdout, stderr });
    });
    // A CLI that exits without reading stdin makes this write fail (EPIPE). Unhandled, that error took the whole server
    // down; the exit code (`close` above) is what decides the result.
    child.stdin.on('error', () => {});
    child.stdin.end(opts.stdin ?? '');
  });
}

async function cliJson<T>(args: string[], opts: { stdin?: string; timeoutMs?: number } = {}): Promise<T> {
  const r = await runCli([...args, '--json'], opts);
  if (r.code === 3) throw new Error('Instabox is signed out on this machine. Ask the user to sign in: Settings → Instabox → Connect Instabox.');
  if (r.code !== 0) throw new Error(redact(`instabox ${args[0]} failed (exit ${r.code}): ${(r.stderr || r.stdout).trim().slice(0, 500)}`));
  try {
    return JSON.parse(r.stdout) as T;
  } catch {
    throw new Error(`instabox ${args[0]} printed no JSON`);
  }
}

/** Instabox's machine states → ours. Unknown values stay `unknown` rather than guessed. */
export function boxState(s: unknown): BoxState {
  switch (s) {
    case 'running':
      return 'running';
    case 'suspended':
    case 'paused':
    case 'suspending':
      return 'paused';
    case 'stopped':
    case 'stopping':
      return 'stopped';
    case 'creating':
    case 'starting':
    case 'pending':
    case 'resuming':
      return 'creating';
    case 'deleted':
    case 'deleting':
      return 'gone';
    default:
      return 'unknown';
  }
}

interface MachineJson {
  id: string;
  name: string;
  state?: string;
  desiredState?: string;
  metadata?: Record<string, unknown>;
  createdAt?: unknown;
  created_at?: unknown;
}

export function toBox(m: MachineJson): Box {
  const meta: Record<string, string> = {};
  for (const [k, v] of Object.entries(m.metadata ?? {})) if (typeof v === 'string') meta[k] = v;
  const made = Date.parse(String(m.createdAt ?? m.created_at ?? ''));
  return { id: m.id, name: m.name, state: boxState(m.state), meta, ...(Number.isFinite(made) ? { createdAt: made } : {}) };
}

/** `create` argv for these options; exported so the test can check nothing secret lands in it. */
export function createArgs(o: CreateBoxOptions): string[] {
  const args = ['create', '--name', o.name];
  if (o.snapshot) args.push('--snapshot', o.snapshot);
  else if (o.template) args.push('--template', o.template);
  args.push('--vcpus', String(o.vcpus), '--mem-mib', String(o.memMib));
  args.push('--auto-suspend', o.autoSuspendMin > 0 ? `${o.autoSuspendMin}m` : '0');
  // Instabox caps the backstop at 24h and fixes it at create; the reaper covers longer Sessions.
  args.push('--delete-after', `${Math.min(24, Math.max(1, o.deleteAfterHours))}h`);
  for (const [k, v] of Object.entries(o.meta)) args.push('--meta', `${k}=${v}`);
  args.push('--no-vault', '--secrets', o.secrets.length ? o.secrets.join(',') : 'none');
  if (Object.keys(o.env).length) args.push('--env-file', '-');
  args.push('--ready-timeout', '5m');
  return args;
}

export const envFile = (env: Record<string, string>) =>
  Object.entries(env)
    .map(([k, v]) => `${k}=${v}`)
    .join('\n') + '\n';

/**
 * The REST credential for leases, in order: the `instabox-api-key` Secret (INSTABOX_API_KEY), the `apiKey` of the CLI's
 * credentials file (a CLI signed in with an API key has no access token), then its `accessToken` while it hasn't expired.
 * Never logged, never cached past the call.
 */
export function apiAuth(now = Date.now(), env: NodeJS.ProcessEnv = process.env): Record<string, string> | null {
  // Both through the secrets registry (`secrets/registry.ts`: `instabox-api-key`, then the `instabox-login` file).
  const key = keyValue('instabox-api-key', env);
  if (key) return { 'X-API-Key': key };
  try {
    const j = JSON.parse(loginFileText('instabox-login', env) ?? '') as { apiKey?: unknown; accessToken?: unknown; accessExpiresAt?: unknown };
    if (typeof j.apiKey === 'string' && j.apiKey) return { 'X-API-Key': j.apiKey };
    if (typeof j.accessToken !== 'string' || !j.accessToken) return null;
    const exp = typeof j.accessExpiresAt === 'string' ? Date.parse(j.accessExpiresAt) : NaN;
    // An unreadable expiry counts as unexpired (the API refuses it if it was); a past one never goes out.
    return Number.isFinite(exp) && exp <= now ? null : { Authorization: `Bearer ${j.accessToken}` };
  } catch {
    return null;
  }
}

/** Whether activity leases have a REST credential (for the Machines page note). */
export const hasLeaseCredential = (env: NodeJS.ProcessEnv = process.env) => apiAuth(Date.now(), env) !== null;

const ID_RE = /^[A-Za-z0-9_.-]{1,80}$/;
const checkId = (id: string) => {
  if (!ID_RE.test(id)) throw new Error(`bad box id ${JSON.stringify(id)}`);
  return id;
};

/**
 * What `instabox exec --json` said. When the script never ran (paused, deleted, unreachable) the CLI exits non-zero and
 * its JSON is `{error: {code, message}}`: that message is the stderr, so callers can say why.
 */
export function execResult(r: CliResult): ExecResult {
  try {
    const j = JSON.parse(r.stdout) as { stdout?: string; stderr?: string; exitCode?: number; truncated?: boolean; error?: { message?: unknown } };
    const why = typeof j.error?.message === 'string' ? j.error.message : '';
    return { code: typeof j.exitCode === 'number' ? j.exitCode : r.code || (why ? 1 : 0), stdout: j.stdout ?? '', stderr: redact(j.stderr ?? why), ...(j.truncated ? { truncated: true } : {}) };
  } catch {
    return { code: r.code || 1, stdout: '', stderr: redact(r.stderr.trim().slice(0, 2000)) };
  }
}

/** ssh options on the mirror's attach line (`attachArgv`): short network drops survive, dead sessions end within 2 min. */
export const KEEPALIVE_OPTIONS = ['-o', 'ServerAliveInterval=15', '-o', 'ServerAliveCountMax=8'];

/**
 * Whether `secrets ls` shows a Secret `name` that the egress proxy delivers on every one of `hosts`. A Secret added in
 * the dashboard may list a wildcard host (`*.nomac.app`) or omit `delivery`, so both count; a Secret delivered as plain
 * env or without hosts does not (the key would not be swapped in on requests to `hosts`). Pure, for tests.
 */
export function secretCovers(items: { name?: string; delivery?: string; hosts?: string[] }[], name: string, hosts: string[]): boolean {
  const covers = (pattern: string, host: string) => pattern === host || (pattern.startsWith('*.') && host.endsWith(pattern.slice(1)));
  return items.some((i) => i.name === name && (i.delivery === undefined || i.delivery === 'proxy') && hosts.every((h) => i.hosts?.some((p) => covers(p, h))));
}

/**
 * ssh options for the push channel (`openRelay`): no tty and never a question on stdin, which carries the relay. Not
 * shared with the mirror's connection, so ending one never ends the other.
 */
const RELAY_OPTIONS = ['-T', '-o', 'BatchMode=yes', '-o', 'ConnectTimeout=20', '-o', 'ControlMaster=no', '-o', 'ControlPath=none'];

/**
 * A long-lived process with piped stdio, joined to the server's shutdown. It leads its own process group, so `kill` also
 * reaches the ssh the CLI starts.
 */
export function spawnRelay(argv: string[], env: NodeJS.ProcessEnv): RelayProcess {
  const child = ownChild(spawn(argv[0]!, argv.slice(1), { stdio: ['pipe', 'pipe', 'pipe'], env, detached: true }));
  if (!child.stdin || !child.stdout || !child.stderr) {
    // Out of file descriptors: Node made no pipes, and emits 'error' later, which unheard would take the server down.
    child.on('error', () => {});
    throw new Error("couldn't start the relay: no pipes (out of file descriptors?)");
  }
  return {
    pid: child.pid,
    stdin: child.stdin,
    stdout: child.stdout,
    stderr: child.stderr,
    onExit: (fn) => {
      child.once('error', (err) => fn(err.message));
      child.once('exit', (code, signal) => fn(signal ?? `exit ${code}`));
    },
    kill: (signal) => {
      try {
        if (child.pid) process.kill(-child.pid, signal);
      } catch {
        // Already gone.
      }
    },
  };
}

export class InstaboxProvider implements BoxProvider {
  readonly name = 'instabox';

  async create(o: CreateBoxOptions): Promise<Box> {
    const env = Object.keys(o.env).length ? envFile(o.env) : undefined;
    try {
      return toBox(await cliJson<MachineJson>(createArgs(o), { stdin: env, timeoutMs: 6 * 60_000 }));
    } catch (err) {
      if (isNameConflict((err as Error).message)) throw new BoxNameConflictError(o.name, (err as Error).message);
      throw err;
    }
  }

  async list(meta: Record<string, string>): Promise<Box[]> {
    const args = ['ls'];
    for (const [k, v] of Object.entries(meta)) args.push('--meta', `${k}=${v}`);
    const all = await cliJson<MachineJson[]>(args, { timeoutMs: 30_000 });
    return (Array.isArray(all) ? all : []).map(toBox);
  }

  async exec(boxId: string, script: string, opts: { timeoutMs?: number } = {}): Promise<ExecResult> {
    const secs = Math.min(600, Math.max(5, Math.ceil((opts.timeoutMs ?? 60_000) / 1000)));
    const r = await runCli(['exec', checkId(boxId), '--stdin', '--json', '--timeout', String(secs), '--', 'bash', '-s'], { stdin: script, timeoutMs: secs * 1000 + 30_000 });
    return execResult(r);
  }

  async putSecret(name: string, value: string, hosts: string[]): Promise<void> {
    if (!/^[A-Z][A-Z0-9_]{0,63}$/.test(name) || hosts.some((h) => !/^[a-z0-9.-]{1,100}$/.test(h))) throw new Error('bad secret name or host');
    const r = await runCli(['secrets', 'set', name, ...hosts.flatMap((h) => ['--host', h]), '--json'], { stdin: value, timeoutMs: 30_000 });
    if (r.code !== 0) throw new Error(`instabox secrets set failed (exit ${r.code})`);
  }

  async hasSecret(name: string, hosts: string[]): Promise<boolean> {
    const out = await cliJson<{ items?: { name?: string; delivery?: string; hosts?: string[] }[] }>(['secrets', 'ls'], { timeoutMs: 30_000 });
    return secretCovers(out.items ?? [], name, hosts);
  }

  async remove(boxId: string): Promise<void> {
    await cliJson(['rm', checkId(boxId), '--yes'], { timeoutMs: 120_000 });
  }

  async stop(boxId: string): Promise<void> {
    await cliJson(['stop', checkId(boxId)], { timeoutMs: 120_000 });
  }

  /** `resume` picks up a paused box; a stopped one needs `start`. */
  async resume(boxId: string): Promise<void> {
    const r = await runCli(['resume', checkId(boxId), '--json'], { timeoutMs: 120_000 });
    if (r.code === 0) return;
    await cliJson(['start', checkId(boxId)], { timeoutMs: 120_000 });
  }

  /**
   * Today's spend isn't reported per day; `usage` gives the billing period's `cost.costUSD`. See `SpendTracker`.
   * Leased Macs (`macosUSD`) are left out: Shephrd never makes one, and a single one ($12 a day) would hold the cap shut.
   */
  async spentToday(): Promise<number | null> {
    return spend.today(async () => {
      const u = await cliJson<{ cost?: Parameters<typeof linuxCost>[0] }>(['usage'], { timeoutMs: 30_000 });
      return linuxCost(u.cost);
    });
  }

  async lease(boxId: string, task: string, ttlSec: number): Promise<void> {
    await this.leaseCall('PUT', boxId, task, { ttlSeconds: Math.min(3600, Math.max(30, Math.round(ttlSec))) });
  }

  async releaseLease(boxId: string, task: string): Promise<void> {
    await this.leaseCall('DELETE', boxId, task);
  }

  private async leaseCall(method: 'PUT' | 'DELETE', boxId: string, task: string, body?: unknown) {
    const auth = apiAuth();
    if (!auth) throw new Error('no Instabox credential for activity leases (set INSTABOX_API_KEY or run `instabox login`)');
    const res = await fetch(`${API}/v1/machines/${encodeURIComponent(checkId(boxId))}/activity-leases/${encodeURIComponent(task)}`, {
      method,
      headers: { ...auth, 'Content-Type': 'application/json' },
      body: body === undefined ? undefined : JSON.stringify(body),
      signal: AbortSignal.timeout(15_000),
    });
    if (!res.ok && !(method === 'DELETE' && res.status === 404)) throw new Error(`activity lease ${method} → HTTP ${res.status}`);
  }

  attachArgv(boxId: string, command: string[]): string[] {
    // The gateway pins host keys by certificate authority and refuses agent/remote forwarding; say no to them anyway.
    // Keepalives: a probe every 15 s keeps an idle session's NAT mapping alive, and ssh rides out up to 2 minutes of
    // lost replies (8 probes) before it gives up, so a short network drop doesn't end the mirror.
    return [findCli() ?? 'instabox', 'ssh', checkId(boxId), '--', '-t', '-o', 'ForwardAgent=no', '-o', 'ClearAllForwardings=yes', ...KEEPALIVE_OPTIONS, ...command];
  }

  /** The channel's argv: the mirror's line without its tty. */
  relayArgv(boxId: string, command: string[]): string[] {
    const argv = this.attachArgv(boxId, command);
    const tty = argv.indexOf('-t', argv.indexOf('--'));
    return [...argv.slice(0, tty), ...RELAY_OPTIONS, ...argv.slice(tty + 1)];
  }

  openRelay(boxId: string, command: string[]): RelayProcess {
    requireCli();
    return spawnRelay(this.relayArgv(boxId, command), cliEnv());
  }
}

/**
 * The billing period's cost without leased Macs, or null when the CLI gave none. 0.8.338 sent a total `costUSD`
 * (Macs included, so `macosUSD` comes off). 0.8.805 sends the parts instead (`runtimeUSD`, `storageUSD`, `egressUSD`,
 * `macosUSD`) and no total: the Linux cost is runtime + storage + egress. (`vcpuUSD` + `memUSD` = `runtimeUSD` exactly, checked on the real Dec 1-19 period.)
 */
export function linuxCost(cost: { costUSD?: unknown; macosUSD?: unknown; runtimeUSD?: unknown; storageUSD?: unknown; egressUSD?: unknown } | undefined): number | null {
  if (typeof cost?.costUSD === 'number') return Math.max(0, cost.costUSD - (typeof cost.macosUSD === 'number' ? cost.macosUSD : 0));
  if (typeof cost?.runtimeUSD !== 'number') return null;
  return Math.max(0, cost.runtimeUSD + (typeof cost.storageUSD === 'number' ? cost.storageUSD : 0) + (typeof cost.egressUSD === 'number' ? cost.egressUSD : 0));
}

/**
 * Instabox reports cost for the billing period, not per day. Today's spend = period cost now − period cost at the
 * first reading of the UTC day (persisted, so a restart keeps the baseline). Before the first reading of a day it's 0.
 */
export class SpendTracker {
  private day = '';
  private base = 0;
  private readonly file: string | null;
  private loaded = false;

  constructor(file: string | null) {
    this.file = file;
  }

  async today(read: () => Promise<number | null>, now = new Date()): Promise<number | null> {
    const cost = await read().catch(() => null);
    if (cost === null) return null;
    const day = now.toISOString().slice(0, 10);
    if (!this.loaded && this.file) {
      this.loaded = true;
      try {
        const j = JSON.parse(await readFile(this.file, 'utf8')) as { day?: string; base?: number };
        if (j.day && typeof j.base === 'number') Object.assign(this, { day: j.day, base: j.base });
      } catch {
        // First run.
      }
    }
    // A new day, or the billing period rolled over (cost went down): start a new baseline.
    if (day !== this.day || cost < this.base) {
      this.day = day;
      this.base = cost;
      if (this.file) {
        const { mkdir, writeFile } = await import('node:fs/promises');
        await mkdir(path.dirname(this.file), { recursive: true }).catch(() => {});
        await writeFile(this.file, JSON.stringify({ day, base: cost })).catch(() => {});
      }
    }
    return Math.max(0, cost - this.base);
  }
}

const spend = new SpendTracker(path.join(config.dataDir, 'cloud', 'spend.json'));
