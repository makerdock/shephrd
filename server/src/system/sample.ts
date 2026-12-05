import { execFile } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import { promisify } from 'node:util';
import type { MemoryPressure, PaneLoad, ThermalState } from '@shephrd/shared';
import { heavyGroups, type HeavyGroup } from './orphans.ts';

const run = promisify(execFile);

/**
 * One cheap reading of this Mac. No sampler here may add load of its own:
 * - CPU: `os.loadavg()` / `os.availableParallelism()` (no process).
 * - Disk: `fs.statfs` on the data dir's volume (no process).
 * - Memory pressure: `sysctl -n kern.memorystatus_vm_pressure_level` (1 normal, 2 warn, 4 critical). On Linux, two file
 *   reads instead (no process): `/proc/meminfo` (MemAvailable / MemTotal) and, when the kernel has it, `/proc/pressure/memory`
 *   (PSI); see `linuxMemory` for the thresholds.
 * - Heavy processes: one `ps -axo pid=,ppid=,pgid=,etime=,pcpu=,rss=,comm=`, then `ps -ww -E -p <heavy pids>` (args + environment) for the
 *   few heavy ones, to read the `HERDR_PANE_ID` each inherited from its agent's pane and tell `node --test` from a server.
 * - Thermal: `pmset -g therm`, at most once a minute (`THERMAL_EVERY_MS`); the Mac app's relayed
 *   `ProcessInfo.thermalState` wins while it is fresh (`POST /api/system/thermal`).
 * - Simulators: `launchd_sim` processes in the same `ps` (one per booted simulator), and `/tmp/shephrd-sim.lock`.
 * - Orphan candidates (orphans.ts): heavy process groups, from the same rows' ppid / pgid / etime; the guard decides
 *   which have no live pane.
 * Every step that fails reads as unknown (null / 0), never as an error.
 */

export const SIM_LOCK = '/tmp/shephrd-sim.lock';

/** Executable basenames that are heavy by themselves. */
const HEAVY = new Set([
  'swift-frontend',
  'swift-build',
  'swift-test',
  'swiftc',
  'xcodebuild',
  'XCBBuildService',
  'clang',
  'ld',
  'ibtool',
  'actool',
  'launchd_sim',
  'Simulator',
  'tsc',
  'esbuild',
  'cargo',
  'rustc',
  'gradle',
  'java',
]);
/** Interpreters that are heavy only when busy or running tests/builds (read from their args). */
const MAYBE = new Set(['node', 'bun', 'deno', 'python3', 'Python']);
export const INTERPRETERS: ReadonlySet<string> = MAYBE;
const TEST_ARGS = /\s--test\b|\bvitest\b|\bjest\b|\bplaywright\b|\btsc\b|\bnext build\b|\bwebpack\b|\bpytest\b/;
/** An interpreter at or over this %CPU counts as heavy even without test args. */
const BUSY_INTERPRETER_CPU = 50;

export interface PsRow {
  pid: number;
  cpu: number;
  rssBytes: number;
  name: string;
  /** Parent pid (1 = launchd) and process group; -1 when the line had no such columns. */
  ppid?: number;
  pgid?: number;
  /** Seconds since it started (`etime`); 0 when unread. */
  elapsedSec?: number;
}

export const PS_COLUMNS = 'pid=,ppid=,pgid=,etime=,pcpu=,rss=,comm=';

/** `ps` `etime` (`[[dd-]hh:]mm:ss`) → seconds; 0 when it doesn't parse. */
export function parseEtime(s: string): number {
  const m = /^(?:(\d+)-)?(?:(\d+):)?(\d+):(\d+)$/.exec(s.trim());
  if (!m) return 0;
  return Number(m[1] ?? 0) * 86400 + Number(m[2] ?? 0) * 3600 + Number(m[3]) * 60 + Number(m[4]);
}

/**
 * `ps -axo pid=,ppid=,pgid=,etime=,pcpu=,rss=,comm=` → rows (comm is a full path that may contain spaces; its basename
 * is the name). The older `pid=,pcpu=,rss=,comm=` shape still parses (no ppid / pgid / age).
 */
export function parsePs(out: string): PsRow[] {
  const rows: PsRow[] = [];
  const name = (comm: string) => comm.slice(comm.lastIndexOf('/') + 1);
  for (const line of out.split('\n')) {
    const full = /^\s*(\d+)\s+(\d+)\s+(\d+)\s+([\d:-]+)\s+([\d.]+)\s+(\d+)\s+(.+)$/.exec(line);
    if (full) {
      const comm = full[7]!.trim();
      rows.push({ pid: Number(full[1]), ppid: Number(full[2]), pgid: Number(full[3]), elapsedSec: parseEtime(full[4]!), cpu: Number(full[5]), rssBytes: Number(full[6]) * 1024, name: name(comm) });
      continue;
    }
    const m = /^\s*(\d+)\s+([\d.]+)\s+(\d+)\s+(.+)$/.exec(line);
    if (!m) continue;
    rows.push({ pid: Number(m[1]), cpu: Number(m[2]), rssBytes: Number(m[3]) * 1024, name: name(m[4]!.trim()) });
  }
  return rows;
}

/** Rows worth a second look: heavy by name, or an interpreter (decided from its args). */
export const candidates = (rows: PsRow[]) => rows.filter((r) => HEAVY.has(r.name) || MAYBE.has(r.name));

/** `ps -ww -E -p … -o pid=,command=` → pid → its command line with the environment appended. */
export function parseEnvPs(out: string): Map<number, string> {
  const m = new Map<number, string>();
  for (const line of out.split('\n')) {
    const r = /^\s*(\d+)\s+(.*)$/.exec(line);
    if (r) m.set(Number(r[1]), r[2]!);
  }
  return m;
}

export const paneOf = (commandWithEnv: string) => /(?:^|\s)HERDR_PANE_ID=(\S+)/.exec(commandWithEnv)?.[1] ?? null;

/** The label a heavy process counts under: its name, or `node --test` for an interpreter's test run. Null: not heavy. */
export function heavyLabel(row: PsRow, commandWithEnv: string | undefined): string | null {
  if (HEAVY.has(row.name)) return row.name;
  if (!MAYBE.has(row.name)) return null;
  // The environment follows the args; only look at the args part (before the first VAR=… token).
  const args = (commandWithEnv ?? '').split(/\s(?=[A-Z_][A-Z0-9_]*=)/)[0] ?? '';
  if (TEST_ARGS.test(` ${args}`)) return `${row.name} ${/--test/.test(args) ? '--test' : 'build'}`;
  if (row.cpu >= BUSY_INTERPRETER_CPU) return row.name;
  return null;
}

/** Heavy processes grouped per pane, heaviest first. `simulators` counts `launchd_sim` (one per booted device). */
export function groupByPane(rows: PsRow[], env: Map<number, string>): { panes: PaneLoad[]; simulators: number } {
  const byPane = new Map<string, PaneLoad>();
  let simulators = 0;
  for (const r of rows) {
    const label = heavyLabel(r, env.get(r.pid));
    if (!label) continue;
    if (r.name === 'launchd_sim') simulators++;
    // An idle watcher (esbuild at 0%) is not load; a simulator still counts toward the simulator total above.
    else if (r.cpu < 1) continue;
    const pane = paneOf(env.get(r.pid) ?? '');
    const key = pane ?? '';
    let p = byPane.get(key);
    if (!p) byPane.set(key, (p = { paneId: pane, agent: null, cpu: 0, rssBytes: 0, processes: {} }));
    p.cpu += r.cpu;
    p.rssBytes += r.rssBytes;
    p.processes[label] = (p.processes[label] ?? 0) + 1;
  }
  const panes = [...byPane.values()].map((p) => ({ ...p, cpu: Math.round(p.cpu) })).sort((a, b) => b.cpu - a.cpu);
  return { panes, simulators };
}

/** `kern.memorystatus_vm_pressure_level`: 1 normal, 2 warn, 4 critical. */
export function pressureLevel(raw: string): MemoryPressure | null {
  const n = Number(raw.trim());
  if (n === 1) return 'normal';
  if (n === 2) return 'warn';
  if (n >= 4) return 'critical';
  return null;
}

/** Linux memory thresholds: warn below 15 % available or PSI `some avg10` over 10; critical below 7 % or PSI `full avg10` over 5. */
export const LINUX_MEM = { warnAvailPct: 15, criticalAvailPct: 7, warnSome: 10, criticalFull: 5 } as const;

/** `/proc/meminfo` → percent of memory available (MemAvailable / MemTotal × 100); null when either line is missing. */
export function parseMeminfo(text: string): number | null {
  const kb = (k: string) => {
    const m = new RegExp(`^${k}:\\s+(\\d+)`, 'm').exec(text);
    return m ? Number(m[1]) : null;
  };
  const total = kb('MemTotal');
  const avail = kb('MemAvailable');
  return total && avail !== null ? (avail / total) * 100 : null;
}

/** `/proc/pressure/memory` (`some avg10=… …` / `full avg10=… …`) → the avg10 of each line; null for a line that's missing. */
export function parsePsi(text: string): { some: number | null; full: number | null } {
  const avg = (kind: string) => {
    const m = new RegExp(`^${kind}\\s.*?\\bavg10=([\\d.]+)`, 'm').exec(text);
    return m ? Number(m[1]) : null;
  };
  return { some: avg('some'), full: avg('full') };
}

/** Memory level from the two Linux readings (either may be null); null when neither was readable. */
export function linuxMemory(availPct: number | null, psi: { some: number | null; full: number | null } | null): MemoryPressure | null {
  if (availPct === null && !psi) return null;
  const t = LINUX_MEM;
  if ((availPct !== null && availPct < t.criticalAvailPct) || (psi?.full ?? 0) > t.criticalFull) return 'critical';
  if ((availPct !== null && availPct < t.warnAvailPct) || (psi?.some ?? 0) > t.warnSome) return 'warn';
  return 'normal';
}

/** Reads Linux memory through `read(path)` (a file's text, or null) so tests don't touch /proc. */
export function readLinuxMemory(read: (file: string) => string | null): MemoryPressure | null {
  const meminfo = read('/proc/meminfo');
  const psi = read('/proc/pressure/memory');
  return linuxMemory(meminfo === null ? null : parseMeminfo(meminfo), psi === null ? null : parsePsi(psi));
}

const readProc = (file: string): string | null => {
  try {
    return fs.readFileSync(file, 'utf8');
  } catch {
    return null;
  }
};

/**
 * `pmset -g therm` → a thermal state from `CPU_Speed_Limit` (100 = not throttled): < 100 fair, < 80 serious, < 50
 * critical. "No thermal warning level has been recorded" (and no speed limit line) is nominal. `speedLimit` is the raw value.
 */
export function parseTherm(out: string): { state: ThermalState | null; speedLimit: number | null } {
  const limit = /CPU_Speed_Limit\s*=\s*(\d+)/.exec(out);
  const warn = /thermal warning level\s*(?:set to|=|:)\s*(\d+)/i.exec(out);
  const speedLimit = limit ? Number(limit[1]) : null;
  let state: ThermalState | null = null;
  if (speedLimit !== null) state = speedLimit < 50 ? 'critical' : speedLimit < 80 ? 'serious' : speedLimit < 100 ? 'fair' : 'nominal';
  if (warn) {
    const lvl = Number(warn[1]);
    const w: ThermalState = lvl >= 3 ? 'critical' : lvl === 2 ? 'serious' : lvl === 1 ? 'fair' : 'nominal';
    if (!state || order(w) > order(state)) state = w;
  }
  if (!state && /No thermal warning level has been recorded/i.test(out)) state = 'nominal';
  return { state, speedLimit };
}

const order = (s: ThermalState) => ['nominal', 'fair', 'serious', 'critical'].indexOf(s);

export interface RawSample {
  at: number;
  load1: number;
  load5: number;
  cores: number;
  memory: MemoryPressure | null;
  disk: { path: string; freeBytes: number; totalBytes: number };
  panes: PaneLoad[];
  simulators: number;
  lockHeld: boolean;
  lockOwner: string | null;
  /** Heavy process groups (orphans.ts `heavyGroups`): the guard picks the orphaned ones. Absent = none. */
  groups?: HeavyGroup[];
}

async function quiet(cmd: string, args: string[], timeout = 5000): Promise<string> {
  try {
    return (await run(cmd, args, { timeout, maxBuffer: 8 * 1024 * 1024 })).stdout;
  } catch {
    return '';
  }
}

/** One reading (`thermal` comes separately: `readThermal`, on its own slower clock). */
export async function sampleSystem(diskPath: string, now = Date.now()): Promise<RawSample> {
  const [load1 = 0, load5 = 0] = os.loadavg();
  const cores = os.availableParallelism?.() ?? os.cpus().length;
  let disk = { path: diskPath, freeBytes: 0, totalBytes: 0 };
  try {
    const s = await fs.promises.statfs(diskPath);
    disk = { path: diskPath, freeBytes: s.bavail * s.bsize, totalBytes: s.blocks * s.bsize };
  } catch {
    // Unknown: 0 never trips the disk thresholds (classify skips 0).
  }
  const memory =
    process.platform === 'linux' ? readLinuxMemory(readProc) : pressureLevel(await quiet('sysctl', ['-n', 'kern.memorystatus_vm_pressure_level']));
  const rows = parsePs(await quiet('ps', ['-axo', PS_COLUMNS]));
  const cand = candidates(rows)
    .sort((a, b) => b.cpu - a.cpu)
    .slice(0, 60);
  const env = cand.length ? parseEnvPs(await quiet('ps', ['-ww', '-E', '-p', cand.map((r) => r.pid).join(','), '-o', 'pid=,command='])) : new Map<number, string>();
  const { panes, simulators } = groupByPane(cand, env);
  const groups = heavyGroups(rows, cand, env, process.pid);
  let lockHeld = false;
  let lockOwner: string | null = null;
  try {
    lockHeld = fs.statSync(SIM_LOCK).isDirectory();
    lockOwner = fs.readFileSync(`${SIM_LOCK}/owner`, 'utf8').trim().slice(0, 120) || null;
  } catch {
    // No lock, or a lock without an owner file.
  }
  return { at: now, load1, load5, cores, memory, disk, panes, simulators, lockHeld, lockOwner, groups };
}

export async function readThermal(): Promise<{ state: ThermalState | null; speedLimit: number | null }> {
  return parseTherm(await quiet('pmset', ['-g', 'therm']));
}
