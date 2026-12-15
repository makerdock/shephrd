import { execFile } from 'node:child_process';
import { readFile } from 'node:fs/promises';

/** `ps -o time=` output (`1-02:03:04`, `01:02:03`, `2:03.45`, `2:03`) as seconds; null when it isn't one. */
export function parseCpuTime(text: string): number | null {
  const m = /^\s*(?:(\d+)-)?(?:(\d+):)?(\d+):(\d+(?:\.\d+)?)\s*$/.exec(text);
  if (!m) return null;
  return Number(m[1] ?? 0) * 86_400 + Number(m[2] ?? 0) * 3600 + Number(m[3]) * 60 + Number(m[4]);
}

/** Linux's user-visible clock tick (`USER_HZ`): 100 on every architecture the kernel exports to userspace. */
const USER_HZ = 100;

/**
 * `/proc/<pid>/stat` as CPU seconds: its own (utime + stime) and its reaped children's (cutime + cstime). The command
 * name (field 2) may hold spaces and parentheses, so fields are counted after the last `)`. Null when it isn't one.
 */
export function parseProcStat(text: string): number | null {
  const after = text.slice(text.lastIndexOf(')') + 1).trim().split(/\s+/);
  // After `)`: state is field 3, so utime..cstime (fields 14..17) are at 11..14.
  const ticks = after.slice(11, 15).map(Number);
  if (ticks.length < 4 || ticks.some((t) => !Number.isFinite(t))) return null;
  return ticks.reduce((a, b) => a + b, 0) / USER_HZ;
}

/**
 * Cumulative CPU seconds a process has used, with the children it has already reaped (null when it is gone or
 * unreadable). The children matter: a reconnect loop's CPU is spent in a new short-lived `ssh` every round, which no
 * one sample ever sees alive, and lands in its parent's reaped-children time. Linux: `/proc/<pid>/stat`; macOS:
 * `ps -S` (sums exited children into the parent).
 */
export function processCpuSeconds(pid: number): Promise<number | null> {
  if (!Number.isInteger(pid) || pid <= 0) return Promise.resolve(null);
  if (process.platform === 'linux') return readFile(`/proc/${pid}/stat`, 'utf8').then(parseProcStat, () => null);
  return new Promise((resolve) => {
    execFile('ps', ['-S', '-o', 'time=', '-p', String(pid)], { timeout: 5000 }, (err, out) => resolve(err ? null : parseCpuTime(String(out))));
  });
}

/** Send `signal` to one process; false when it is gone or not ours. */
export function signalProcess(pid: number, signal: NodeJS.Signals): boolean {
  if (!Number.isInteger(pid) || pid <= 1) return false;
  try {
    process.kill(pid, signal);
    return true;
  } catch {
    return false;
  }
}
