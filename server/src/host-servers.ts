import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';

/**
 * Two Shephrd servers on one host (a root install and a user install, say): nothing else tells them apart, and a Mac
 * can pair to the wrong one. Each server writes `<registry>/<server id>.json` (`{id, pid, port, dataDir, startedAt}`,
 * mode 0644) at startup and removes it on exit; the registry is `/tmp/shephrd-servers` (mode 1777), shared by every
 * user on the host. Another server is any entry with a different id whose pid is still alive (`kill -0`; EPERM counts
 * as alive, the other user's process). Stale files of dead pids are ignored and swept. Nothing here refuses anything:
 * the result is a one-line warning in `GET /api/server` (`hostWarning`) and in `shephrd pair`.
 *
 * `/tmp` is shared with every local user, and a hosted server runs as root, so the registry trusts nothing in it
 * (`trustedDir`): the directory is used only when it is a real directory (not a symlink), sticky, and owned by root or by
 * this server's user, else detection is skipped. The entry is written with O_NOFOLLOW, so a planted symlink is never
 * followed. Entries read back are skipped if they are symlinks, over 4 KB, or malformed, and their text is cleaned
 * (no control characters, 200 characters at most) before it reaches the warning. Only files this user owns are swept.
 * `hostId` is a hash of /etc/machine-id (else the hostname), so two ids on one host share it.
 */

export const HOST_REGISTRY = '/tmp/shephrd-servers';

export interface HostEntry {
  id: string;
  pid: number;
  port: number;
  dataDir: string;
  startedAt: number;
}

/** A stable, non-reversible id for this host: sha256 of /etc/machine-id (else the hostname), first 16 hex. */
export function hostFingerprint(hostname: string, readMachineId: () => string | null = () => readOrNull('/etc/machine-id')): string {
  const raw = readMachineId()?.trim() || hostname;
  return crypto.createHash('sha256').update(`shephrd-host:${raw}`).digest('hex').slice(0, 16);
}

function readOrNull(file: string): string | null {
  try {
    return fs.readFileSync(file, 'utf8');
  } catch {
    return null;
  }
}

export const pidAlive = (pid: number): boolean => {
  try {
    process.kill(pid, 0);
    return true;
  } catch (e) {
    return (e as NodeJS.ErrnoException).code === 'EPERM';
  }
};

const myUid = (): number => (typeof process.getuid === 'function' ? process.getuid() : -1);

/**
 * The registry directory when it is safe to use: a real directory (lstat: never a symlink), sticky (others can't remove or
 * rename our entry), owned by root or by us. Made here (mode 1777) when missing. Null: skip detection.
 */
export function trustedDir(dir: string, uid = myUid()): string | null {
  try {
    try {
      fs.mkdirSync(dir, { mode: 0o1777 });
      fs.chmodSync(dir, 0o1777);
    } catch (e) {
      if ((e as NodeJS.ErrnoException).code !== 'EEXIST') return null;
    }
    const st = fs.lstatSync(dir);
    if (!st.isDirectory() || st.isSymbolicLink()) return null;
    if (st.uid !== 0 && st.uid !== uid) return null;
    if ((st.mode & 0o1000) === 0) return null;
    return dir;
  } catch {
    return null;
  }
}

const clean = (v: string, max = 200): string => v.replace(/[\u0000-\u001f\u007f]/g, ' ').slice(0, max);

/** Writes this server's entry and removes it on exit. Best effort: an untrusted or read-only /tmp just means no detection. */
export function registerServer(entry: HostEntry, dir = HOST_REGISTRY): void {
  try {
    if (!trustedDir(dir)) return;
    if (!/^[A-Za-z0-9_-]+$/.test(entry.id)) return;
    const file = path.join(dir, `${entry.id}.json`);
    // O_NOFOLLOW: a symlink planted at our file name fails the open instead of redirecting the write.
    const fd = fs.openSync(file, fs.constants.O_WRONLY | fs.constants.O_CREAT | fs.constants.O_TRUNC | fs.constants.O_NOFOLLOW, 0o644);
    try {
      fs.writeSync(fd, JSON.stringify(entry) + '\n');
    } finally {
      fs.closeSync(fd);
    }
    process.once('exit', () => {
      try {
        fs.unlinkSync(file);
      } catch {}
    });
  } catch {}
}

/** The live servers other than `selfId` in the registry. */
export function otherServers(selfId: string, dir = HOST_REGISTRY, alive: (pid: number) => boolean = pidAlive): HostEntry[] {
  const out: HostEntry[] = [];
  let names: string[] = [];
  if (!trustedDir(dir)) return out;
  try {
    names = fs.readdirSync(dir);
  } catch {
    return out;
  }
  for (const n of names) {
    if (!n.endsWith('.json')) continue;
    const file = path.join(dir, n);
    let e: HostEntry;
    let owner: number;
    try {
      const st = fs.lstatSync(file);
      if (!st.isFile() || st.size > 4096) continue;
      owner = st.uid;
      e = JSON.parse(fs.readFileSync(file, 'utf8')) as HostEntry;
    } catch {
      continue;
    }
    if (!e || typeof e.id !== 'string' || !Number.isInteger(e.pid) || e.pid <= 0 || typeof e.dataDir !== 'string' || e.id === selfId) continue;
    if (!alive(e.pid)) {
      // Sweep only our own stale entries; another user's is theirs to remove (the sticky bit says so too).
      if (owner === myUid()) {
        try {
          fs.unlinkSync(file);
        } catch {}
      }
      continue;
    }
    out.push({ id: clean(e.id, 64), pid: e.pid, port: Number.isInteger(e.port) ? e.port : 0, dataDir: clean(e.dataDir), startedAt: Number(e.startedAt) || 0 });
  }
  return out;
}

/** The one-line warning, or null when this is the only server on the host. */
export function hostWarning(others: HostEntry[]): string | null {
  if (!others.length) return null;
  const dirs = others.map((o) => `${o.dataDir}${o.port ? `, port ${o.port}` : ''}`).join('; ');
  return `Another Shephrd server runs on this host (data dir ${dirs}): check you are pairing the one you mean.`;
}
