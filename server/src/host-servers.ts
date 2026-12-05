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

/** Writes this server's entry and removes it on exit. Best effort: a read-only /tmp just means no detection. */
export function registerServer(entry: HostEntry, dir = HOST_REGISTRY): void {
  try {
    fs.mkdirSync(dir, { recursive: true, mode: 0o1777 });
    try {
      fs.chmodSync(dir, 0o1777);
    } catch {}
    const file = path.join(dir, `${entry.id}.json`);
    fs.writeFileSync(file, JSON.stringify(entry) + '\n', { mode: 0o644 });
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
  try {
    names = fs.readdirSync(dir);
  } catch {
    return out;
  }
  for (const n of names) {
    if (!n.endsWith('.json')) continue;
    const file = path.join(dir, n);
    let e: HostEntry;
    try {
      e = JSON.parse(fs.readFileSync(file, 'utf8')) as HostEntry;
    } catch {
      continue;
    }
    if (typeof e.id !== 'string' || typeof e.pid !== 'number' || typeof e.dataDir !== 'string' || e.id === selfId) continue;
    if (!alive(e.pid)) {
      try {
        fs.unlinkSync(file);
      } catch {}
      continue;
    }
    out.push(e);
  }
  return out;
}

/** The one-line warning, or null when this is the only server on the host. */
export function hostWarning(others: HostEntry[]): string | null {
  if (!others.length) return null;
  const dirs = others.map((o) => `${o.dataDir}${o.port ? `, port ${o.port}` : ''}`).join('; ');
  return `Another Shephrd server runs on this host (data dir ${dirs}): check you are pairing the one you mean.`;
}
