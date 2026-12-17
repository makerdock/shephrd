import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { config } from '../config.ts';
import { redact } from '../redact.ts';
import { findBin, run } from '../setup/exec.ts';
import { git as gitRun, lastLine } from '../workspaces/sync.ts';

/**
 * Housekeeping (docs/API.md "Updates"): what the idle server tidies after an update, or on its own once a day. Only
 * clearly disposable things, each through an allowlist (`disposable`) checked again right before the delete:
 * - the old update worktree `<dataDir>/update/app`, only through `git worktree remove` (never `--force`, so unsaved work stays);
 * - `shephrd-*` temp entries in the OS temp dir (Shephrd's own `mkdtemp` prefix) older than `tmpKeepDays`;
 * - rotated server logs (`server.log.N`) older than `logKeepDays`, and a live `server.log` over `logMaxMb`, which is
 *   copied to `server.log.1` (its tail) and truncated, because launchd keeps it open.
 * Never branches, other worktrees, user files, sessions, or anything in the primary checkout.
 */

export interface AutoSettings {
  /** Update itself and run housekeeping while idle. Off by default: an idle update restarts prod onto new main, a deploy the user turns on. */
  enabled: boolean;
  /** Check every this many minutes. */
  intervalMin: number;
  /** How long nothing may have happened before the gate opens. */
  quietSec: number;
  /** Update herdr with its own `herdr update`. */
  herdr: boolean;
  /** Clean the disposable files. */
  cleanup: boolean;
  tmpKeepDays: number;
  logKeepDays: number;
  logMaxMb: number;
}

export const DEFAULT_AUTO: AutoSettings = { enabled: false, intervalMin: 10, quietSec: 120, herdr: true, cleanup: true, tmpKeepDays: 3, logKeepDays: 14, logMaxMb: 50 };

/** `<dataDir>/auto-update.json`: any of `AutoSettings`. `SHEPHRD_AUTO_UPDATE=0` forces it off whatever the file says. */
export const autoFile = () => path.join(config.dataDir, 'auto-update.json');

const NUMBERS = ['intervalMin', 'quietSec', 'tmpKeepDays', 'logKeepDays', 'logMaxMb'] as const;
const FLAGS = ['enabled', 'herdr', 'cleanup'] as const;

/** The file over the defaults; a missing or broken file, or a wrong-typed or out-of-range value, keeps the default. */
export function readAutoSettings(raw: string | null, env: NodeJS.ProcessEnv = process.env): AutoSettings {
  const s: AutoSettings = { ...DEFAULT_AUTO };
  if (raw) {
    try {
      const j = JSON.parse(raw) as Record<string, unknown>;
      for (const k of NUMBERS) if (typeof j[k] === 'number' && Number.isFinite(j[k]) && j[k] >= 1) s[k] = j[k];
      for (const k of FLAGS) if (typeof j[k] === 'boolean') s[k] = j[k];
    } catch {
      // A half-written file: keep the defaults until it parses.
    }
  }
  if (env.SHEPHRD_AUTO_UPDATE === '0') s.enabled = false;
  return s;
}

export function loadAutoSettings(file = autoFile()): AutoSettings {
  try {
    return readAutoSettings(fs.readFileSync(file, 'utf8'));
  } catch {
    return readAutoSettings(null);
  }
}

export interface CleanCtx {
  /** The git checkout `git worktree remove` runs from. */
  checkout: string;
  dataDir: string;
  tmpDir: string;
  logDir: string;
  now: number;
  settings: Pick<AutoSettings, 'tmpKeepDays' | 'logKeepDays' | 'logMaxMb'>;
}

const DAY = 86_400_000;
const ROTATED_LOG = /^server\.log\.[A-Za-z0-9._-]+$/;

/** The allowlist: the only paths housekeeping may remove. Direct children only, never a symlink, never a path with `..`. */
export function disposable(p: string, ctx: Pick<CleanCtx, 'dataDir' | 'tmpDir' | 'logDir'>): 'worktree' | 'tmp' | 'log' | null {
  if (!path.isAbsolute(p) || p.split(path.sep).includes('..')) return null;
  try {
    if (fs.lstatSync(p).isSymbolicLink()) return null;
  } catch {
    return null;
  }
  const dir = path.dirname(p);
  const name = path.basename(p);
  if (p === path.join(ctx.dataDir, 'update', 'app')) return 'worktree';
  if (dir === ctx.tmpDir && name.startsWith('shephrd-') && name.length > 'shephrd-'.length) return 'tmp';
  if (dir === ctx.logDir && ROTATED_LOG.test(name)) return 'log';
  return null;
}

export interface Cleaned {
  what: string;
  path: string;
  bytes: number;
}

const sizeOf = (p: string): number => {
  try {
    const st = fs.lstatSync(p);
    if (!st.isDirectory()) return st.size;
    return fs.readdirSync(p).reduce((n, f) => n + sizeOf(path.join(p, f)), 0);
  } catch {
    return 0;
  }
};

/** Removes the disposable things; returns what it did and what it left alone and why. Never throws on one entry. */
export async function cleanup(ctx: CleanCtx, stillIdle: () => boolean = () => true): Promise<{ cleaned: Cleaned[]; kept: string[] }> {
  const cleaned: Cleaned[] = [];
  const kept: string[] = [];

  // 1. The old update worktree: git removes it (refusing when it has changes), then nothing else of it is touched.
  const wt = path.join(ctx.dataDir, 'update', 'app');
  if (fs.existsSync(wt) && disposable(wt, ctx) === 'worktree' && stillIdle()) {
    const bytes = sizeOf(wt);
    const r = await gitRun(ctx.checkout, ['worktree', 'remove', wt], 60_000);
    if (r.ok) cleaned.push({ what: 'the old update worktree', path: wt, bytes });
    else kept.push(`${wt}: kept (${lastLine(r.err)})`);
  }

  // 2. Stale temp entries Shephrd made.
  let names: string[] = [];
  try {
    names = fs.readdirSync(ctx.tmpDir);
  } catch {
    // No temp dir to read.
  }
  for (const name of names) {
    const p = path.join(ctx.tmpDir, name);
    if (disposable(p, ctx) !== 'tmp') continue;
    let age: number;
    try {
      age = ctx.now - fs.lstatSync(p).mtimeMs;
    } catch {
      continue;
    }
    if (age < ctx.settings.tmpKeepDays * DAY || !stillIdle()) continue;
    const bytes = sizeOf(p);
    try {
      fs.rmSync(p, { recursive: true, force: false, maxRetries: 0 });
      cleaned.push({ what: 'a stale temp entry', path: p, bytes });
    } catch (err) {
      kept.push(`${p}: kept (${(err as Error).message})`);
    }
  }

  // 3. Logs: old rotated ones go; a live one over the cap keeps its tail in `.1`.
  try {
    for (const name of fs.readdirSync(ctx.logDir)) {
      const p = path.join(ctx.logDir, name);
      if (disposable(p, ctx) !== 'log' || !stillIdle()) continue;
      const st = fs.lstatSync(p);
      if (ctx.now - st.mtimeMs < ctx.settings.logKeepDays * DAY) continue;
      fs.rmSync(p, { force: false });
      cleaned.push({ what: 'an old rotated log', path: p, bytes: st.size });
    }
    const live = path.join(ctx.logDir, 'server.log');
    const st = fs.existsSync(live) && !fs.lstatSync(live).isSymbolicLink() ? fs.statSync(live) : null;
    const cap = ctx.settings.logMaxMb * 1024 * 1024;
    if (st?.isFile() && st.size > cap && stillIdle()) {
      const keep = Math.min(st.size, 5 * 1024 * 1024);
      const fd = fs.openSync(live, 'r');
      const tail = Buffer.alloc(keep);
      fs.readSync(fd, tail, 0, keep, st.size - keep);
      fs.closeSync(fd);
      fs.writeFileSync(path.join(ctx.logDir, 'server.log.1'), tail);
      fs.truncateSync(live, 0);
      cleaned.push({ what: 'server.log over its cap (its last 5 MB are in server.log.1)', path: live, bytes: st.size - keep });
    }
  } catch (err) {
    kept.push(`logs: ${(err as Error).message}`);
  }
  return { cleaned, kept };
}

export const liveCleanCtx = (settings: AutoSettings, now = Date.now()): CleanCtx => ({ checkout: path.resolve(import.meta.dirname, '../../..'), dataDir: config.dataDir, tmpDir: fs.realpathSync(os.tmpdir()), logDir: path.join(config.dataDir, 'logs'), now, settings });

/** herdr's own upgrade path (`herdr update`, the one deploy/vps/install.sh names). Not installed: skipped. Never forced. */
export async function updateHerdr(bin = config.herdrBin, exec: typeof run = run): Promise<{ ran: boolean; before: string | null; after: string | null; detail: string }> {
  const file = bin.includes(path.sep) ? bin : findBin(bin);
  if (!file) return { ran: false, before: null, after: null, detail: 'herdr is not installed on this PATH' };
  const version = async () => {
    const r = await exec(file, ['--version'], { timeoutMs: 15_000 });
    return r.code === 0 ? r.stdout.trim().split('\n')[0]!.slice(0, 80) : null;
  };
  const before = await version();
  const r = await exec(file, ['update'], { timeoutMs: 5 * 60_000 });
  const after = await version();
  if (r.code !== 0) return { ran: true, before, after, detail: redact(`herdr update failed: ${lastLine(r.stderr || r.stdout)}`) };
  return { ran: true, before, after, detail: before && after && before !== after ? `herdr ${before} → ${after} (a running herdr keeps its old version until it restarts)` : `herdr is current${after ? ` (${after})` : ''}` };
}
