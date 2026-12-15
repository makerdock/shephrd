/**
 * Runs one allowlisted command on this machine: `spawn(bin, argv)` with an argv array and **no shell**, so nothing in
 * an argument is ever interpreted. stdin is closed (a CLI that prompts fails instead of waiting), the environment is
 * the server's login plus a few non-interactive switches (not the whole environment: no unrelated secrets), the time
 * is bounded (the whole process group is killed), and at most `MAX_COLLECT` bytes per stream are kept.
 */
import { spawn } from 'node:child_process';
import { ownChild } from '../shutdown.ts';

export interface RunInput {
  bin: string;
  argv: string[];
  cwd: string;
  timeoutMs: number;
  env: NodeJS.ProcessEnv;
}

export interface RunResult {
  /** null when the process was killed by the time limit or a signal. */
  exitCode: number | null;
  stdout: string;
  stderr: string;
  timedOut: boolean;
  /** The binary isn't installed (ENOENT) or couldn't start. */
  spawnError: string | null;
  /** The binary isn't on PATH (ENOENT). */
  missing?: boolean;
  /** Bytes read past the in-memory limit and thrown away. */
  lost: number;
}

export type Runner = (i: RunInput) => Promise<RunResult>;

const MAX_COLLECT = 2 * 1024 * 1024;
const KILL_GRACE_MS = 2000;

/** The variables the CLIs need for the server's own login, and nothing else from this process's environment. */
const PASS = /^(PATH|HOME|USER|LOGNAME|SHELL|LANG|LC_[A-Z]+|TMPDIR|TZ|XDG_[A-Z_]+|RAILWAY_[A-Z_]+|VERCEL_[A-Z_]+|GH_[A-Z_]+|GITHUB_TOKEN|NODE_EXTRA_CA_CERTS|SSL_CERT_FILE|HTTPS?_PROXY|NO_PROXY|https?_proxy|no_proxy)$/;

export function cliEnv(env: NodeJS.ProcessEnv): NodeJS.ProcessEnv {
  const out: NodeJS.ProcessEnv = {};
  for (const [k, v] of Object.entries(env)) if (v !== undefined && PASS.test(k)) out[k] = v;
  return { ...out, CI: '1', NO_COLOR: '1', FORCE_COLOR: '0', TERM: 'dumb', GH_PROMPT_DISABLED: '1', GH_NO_UPDATE_NOTIFIER: '1', VERCEL_TELEMETRY_DISABLED: '1', RAILWAY_NO_TELEMETRY: '1', DO_NOT_TRACK: '1' };
}

/** The login variables a CLI may be given by the server's own env or env file (`~/.shephrd/.env`): token auth, no interactive login. */
export const AUTH_VARS: Record<string, readonly string[]> = {
  railway: ['RAILWAY_TOKEN', 'RAILWAY_API_TOKEN'],
  vercel: ['VERCEL_TOKEN', 'VERCEL_ORG_ID', 'VERCEL_PROJECT_ID'],
  gh: [],
};

export const runCommand: Runner = (i) =>
  new Promise((resolve) => {
    let child: ReturnType<typeof spawn>;
    try {
      child = ownChild(spawn(i.bin, i.argv, { cwd: i.cwd, env: i.env, stdio: ['ignore', 'pipe', 'pipe'], shell: false, detached: true }));
    } catch (err) {
      return resolve({ exitCode: null, stdout: '', stderr: '', timedOut: false, spawnError: (err as Error).message, lost: 0 });
    }
    const out: Buffer[] = [];
    const err: Buffer[] = [];
    let outN = 0;
    let errN = 0;
    let lost = 0;
    let timedOut = false;
    let spawnError: string | null = null;
    let missing = false;
    const take = (chunks: Buffer[], n: number, c: Buffer) => {
      const room = MAX_COLLECT - n;
      if (room <= 0) return void (lost += c.length);
      chunks.push(c.length > room ? c.subarray(0, room) : c);
      if (c.length > room) lost += c.length - room;
    };
    child.stdout!.on('data', (c: Buffer) => {
      take(out, outN, c);
      outN += c.length;
    });
    child.stderr!.on('data', (c: Buffer) => {
      take(err, errN, c);
      errN += c.length;
    });
    const killGroup = (sig: NodeJS.Signals) => {
      try {
        if (child.pid) process.kill(-child.pid, sig);
      } catch {
        // already gone
      }
    };
    const timer = setTimeout(() => {
      timedOut = true;
      killGroup('SIGTERM');
      setTimeout(() => killGroup('SIGKILL'), KILL_GRACE_MS).unref();
    }, i.timeoutMs);
    child.on('error', (e) => {
      missing = (e as NodeJS.ErrnoException).code === 'ENOENT';
      spawnError = missing ? `${i.bin} is not installed on the Shephrd server` : e.message;
    });
    child.on('close', (code) => {
      clearTimeout(timer);
      // A leftover child holding the pipes open would have kept 'close' from firing; make sure the group is gone.
      killGroup('SIGKILL');
      resolve({ exitCode: timedOut ? null : code, stdout: Buffer.concat(out).toString('utf8'), stderr: Buffer.concat(err).toString('utf8'), timedOut, spawnError, missing, lost });
    });
  });
