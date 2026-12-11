import { spawn } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { ownChild } from '../shutdown.ts';

/** Running a setup CLI: no shell, no token in argv, and a PATH that covers where Shephrd and Homebrew put tools. */

/** Where Shephrd installs tools: the user's own bin, no sudo. */
export const binDir = () => path.join(os.homedir(), '.local', 'bin');

/** `current`, plus the places setup CLIs live that launchd, systemd or a bare shell may leave out (npm sits beside node). */
export function setupPath(current: string = process.env.PATH ?? ''): string {
  const dirs = current.split(path.delimiter).filter(Boolean);
  for (const dir of [binDir(), path.join(os.homedir(), '.opencode', 'bin'), '/opt/homebrew/bin', '/usr/local/bin', path.dirname(process.execPath)]) if (!dirs.includes(dir)) dirs.push(dir);
  return dirs.join(path.delimiter);
}

/** `BROWSER=true`: a CLI must never open a page on the server itself; the app opens it where the user is. */
export function setupEnv(strip: string[] = []): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = { ...process.env, PATH: setupPath(), BROWSER: 'true', NO_COLOR: '1' };
  for (const name of strip) delete env[name];
  return env;
}

export function findBin(name: string, searchPath: string = setupPath()): string | null {
  for (const dir of searchPath.split(path.delimiter)) {
    const file = path.join(dir, name);
    try {
      fs.accessSync(file, fs.constants.X_OK);
      if (fs.statSync(file).isFile()) return file;
    } catch {
      // Not here.
    }
  }
  return null;
}

export interface RunResult {
  code: number;
  stdout: string;
  stderr: string;
  /** Killed for taking too long. */
  timedOut: boolean;
}

/** Never rejects: a command that can't start is code 127. */
export function run(cmd: string, args: string[], opts: { timeoutMs?: number; strip?: string[]; cwd?: string; signal?: AbortSignal } = {}): Promise<RunResult> {
  return new Promise((resolve) => {
    const child = ownChild(spawn(cmd, args, { stdio: ['ignore', 'pipe', 'pipe'], env: setupEnv(opts.strip), cwd: opts.cwd ?? os.homedir() }));
    let stdout = '';
    let stderr = '';
    let timedOut = false;
    child.stdout.setEncoding('utf8').on('data', (d: string) => (stdout = (stdout + d).slice(-200_000)));
    child.stderr.setEncoding('utf8').on('data', (d: string) => (stderr = (stderr + d).slice(-20_000)));
    const kill = () => child.kill('SIGKILL');
    const timer = setTimeout(() => {
      timedOut = true;
      kill();
    }, opts.timeoutMs ?? 15_000);
    opts.signal?.addEventListener('abort', kill, { once: true });
    if (opts.signal?.aborted) kill();
    const done = (code: number) => {
      clearTimeout(timer);
      opts.signal?.removeEventListener('abort', kill);
      resolve({ code, stdout, stderr, timedOut });
    };
    child.on('error', (err) => {
      stderr += err.message;
      done(127);
    });
    // `exit`, not `close`: a grandchild holding the pipes must not outlive the timeout.
    child.on('exit', (code) => setImmediate(() => done(code ?? 1)));
  });
}
