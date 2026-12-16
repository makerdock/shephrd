import { execFile } from 'node:child_process';
import { existsSync } from 'node:fs';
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
 * macOS: `ps` cannot report reaped children. Measured on macOS 26 (arm64): a bash that had reaped 2.3 s of children's
 * CPU reads `0:00.00` from `ps -o time=` and from `ps -S -o time=` alike (`-S` is documented to add exited children,
 * and does not). The kernel does keep it: `proc_pid_rusage` (libproc, flavor RUSAGE_INFO_V2) returns the process's own
 * time and `ri_child_user_time`/`ri_child_system_time`, in Mach time units. This script reads them through ctypes and
 * prints `<own seconds> <reaped children seconds>`; it needs no install, but it needs a Python.
 */
const RUSAGE_PY = [
  'import ctypes,sys',
  'l=ctypes.CDLL("/usr/lib/libproc.dylib")',
  'class T(ctypes.Structure): _fields_=[("n",ctypes.c_uint32),("d",ctypes.c_uint32)]',
  't=T(); ctypes.CDLL("/usr/lib/libSystem.B.dylib").mach_timebase_info(ctypes.byref(t))',
  'b=(ctypes.c_uint64*64)()',
  'if l.proc_pid_rusage(int(sys.argv[1]),2,ctypes.byref(b))!=0: sys.exit(1)',
  'f=t.n/t.d/1e9',
  // After the 16-byte uuid: user, system, ..., ri_child_user_time (index 10), ri_child_system_time (11).
  'print((b[2]+b[3])*f,(b[12]+b[13])*f)',
].join('\n');

/** The Apple-signed Python of the Command Line Tools or Xcode; never `/usr/bin/python3`, whose stub opens an install dialog. */
const MAC_PYTHONS = ['/Library/Developer/CommandLineTools/usr/bin/python3', '/Applications/Xcode.app/Contents/Developer/Library/Frameworks/Python3.framework/Versions/Current/bin/python3'];

/** `<own> <children>` seconds (`RUSAGE_PY`'s output) as their sum; null when it isn't that. */
export function parseRusageOut(text: string): number | null {
  const m = /^\s*(\d+(?:\.\d+)?(?:e[-+]?\d+)?)\s+(\d+(?:\.\d+)?(?:e[-+]?\d+)?)\s*$/i.exec(text);
  return m ? Number(m[1]) + Number(m[2]) : null;
}

function psCpuSeconds(pid: number): Promise<number | null> {
  return new Promise((resolve) => {
    execFile('ps', ['-o', 'time=', '-p', String(pid)], { timeout: 5000 }, (err, out) => resolve(err ? null : parseCpuTime(String(out))));
  });
}

/**
 * Cumulative CPU seconds a process has used, with the children it has already reaped (null when it is gone or
 * unreadable). The children matter: a reconnect loop's CPU is spent in a new short-lived `ssh` every round, which no
 * one sample ever sees alive, and lands in its parent's reaped-children time. Linux: `/proc/<pid>/stat`. macOS:
 * `proc_pid_rusage` (above); on a Mac with no Command Line Tools it falls back to `ps -o time=`, the process's own CPU
 * only, which is blind to that loop (a hot tab is then caught only when a live process in it burns the CPU).
 */
export function processCpuSeconds(pid: number): Promise<number | null> {
  if (!Number.isInteger(pid) || pid <= 0) return Promise.resolve(null);
  if (process.platform === 'linux') return readFile(`/proc/${pid}/stat`, 'utf8').then(parseProcStat, () => null);
  const python = process.platform === 'darwin' ? MAC_PYTHONS.find((p) => existsSync(p)) : undefined;
  if (!python) return psCpuSeconds(pid);
  return new Promise((resolve) => {
    execFile(python, ['-c', RUSAGE_PY, String(pid)], { timeout: 5000 }, (err, out) => (err ? psCpuSeconds(pid).then(resolve) : resolve(parseRusageOut(String(out)))));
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
