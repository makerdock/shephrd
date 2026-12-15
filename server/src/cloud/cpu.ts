import { execFile } from 'node:child_process';

/** `ps -o time=` output (`1-02:03:04`, `01:02:03`, `2:03.45`, `2:03`) as seconds; null when it isn't one. */
export function parseCpuTime(text: string): number | null {
  const m = /^\s*(?:(\d+)-)?(?:(\d+):)?(\d+):(\d+(?:\.\d+)?)\s*$/.exec(text);
  if (!m) return null;
  return Number(m[1] ?? 0) * 86_400 + Number(m[2] ?? 0) * 3600 + Number(m[3]) * 60 + Number(m[4]);
}

/** Cumulative CPU seconds a process has used (`ps`, the same on macOS and Linux); null when it is gone or unreadable. */
export function processCpuSeconds(pid: number): Promise<number | null> {
  if (!Number.isInteger(pid) || pid <= 0) return Promise.resolve(null);
  return new Promise((resolve) => {
    execFile('ps', ['-o', 'time=', '-p', String(pid)], { timeout: 5000 }, (err, out) => resolve(err ? null : parseCpuTime(String(out))));
  });
}
