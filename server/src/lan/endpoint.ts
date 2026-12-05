import fs from 'node:fs';
import path from 'node:path';
import type { LanDevices } from './devices.ts';

/**
 * The address and certificate the listener last came up with, kept in `<dir>/endpoint.json`. A phone pins both, so when
 * the next start finds either different (the box moved or got a new IP, the certificate was remade, a Workspace move put
 * the server somewhere else), every paired phone is marked "needs re-pair" once (`LanDevices.markNeedsRepair`). The first
 * start has nothing to compare with and marks nobody.
 */

export type Endpoint = { url: string; fingerprint: string | null };

const FILE = 'endpoint.json';

function read(dir: string): Endpoint | null {
  try {
    const j = JSON.parse(fs.readFileSync(path.join(dir, FILE), 'utf8'));
    return typeof j?.url === 'string' ? { url: j.url, fingerprint: typeof j.fingerprint === 'string' ? j.fingerprint : null } : null;
  } catch {
    return null;
  }
}

/** Records `now` as the last endpoint; returns how many phones the change marked (0 when nothing changed). */
export function noteEndpoint(dir: string, now: Endpoint, devices: LanDevices): number {
  const before = read(dir);
  if (before && before.url === now.url && before.fingerprint === now.fingerprint) return 0;
  fs.writeFileSync(path.join(dir, FILE), JSON.stringify(now, null, 2) + '\n', { mode: 0o600 });
  return before ? devices.markNeedsRepair() : 0;
}
