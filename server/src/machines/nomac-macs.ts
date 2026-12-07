import fs from 'node:fs';
import path from 'node:path';
import type { Machine, NomacMacInfo } from '@shephrd/shared';
import { config } from '../config.ts';
import { readNomacKey } from '../cloud/nomac.ts';

/**
 * The Machines page's per-Mac NoMac rows (docs/API.md "Machines"): NoMac's own list of the account's running Macs and
 * jobs, joined to a ledger of which Session's box ran `nomac start`.
 *
 * Attribution is recorded, never guessed. A box's `nomac` shim (`cloud/nomac.ts`, `nomacShimScript`) writes a
 * `nomac_started` call to the outbox after a successful `nomac start` / `nomac attach`; the bridge runs it with the
 * pane that box is tracked as (`recordMacStarter`). A Mac nobody recorded (started by hand, from another machine, or
 * before the shim existed) is shown as unknown.
 */

export interface Starter {
  paneId: string;
  boxId: string;
  at: number;
}

const LIMIT = 50;
const file = () => path.join(config.dataDir, 'cloud', 'nomac-starters.json');

export function readStarters(): Record<string, Starter> {
  try {
    const j = JSON.parse(fs.readFileSync(file(), 'utf8')) as Record<string, Starter>;
    return j && typeof j === 'object' ? j : {};
  } catch {
    return {};
  }
}

/** Remember that `paneId` (in `boxId`) ran `nomac start` for Mac `macId`. The newest `LIMIT` are kept. */
export function recordMacStarter(macId: string, paneId: string, boxId: string, now = Date.now()): void {
  const all = { ...readStarters(), [macId]: { paneId, boxId, at: now } };
  const keep = Object.entries(all).sort((a, b) => b[1].at - a[1].at).slice(0, LIMIT);
  fs.mkdirSync(path.dirname(file()), { recursive: true });
  const tmp = `${file()}.${process.pid}.tmp`;
  fs.writeFileSync(tmp, JSON.stringify(Object.fromEntries(keep), null, 2), { mode: 0o600 });
  fs.renameSync(tmp, file());
}

/**
 * Who holds a lease on a Mac (`mac/scripts/nomac-run.sh`): the box's helper appends a `nomac_lease {mac, action, key}` call
 * when it takes or releases one. The lease book itself lives on the Mac (`nomac-lease.sh`); this copy only lets the Machines
 * page name the holders, so it shows a lease for `LEASE_SHOWN_MS` after it was taken (the helper's own timeout is 15 minutes of
 * silence, but a long run renews on the Mac only) unless it was released.
 */
export interface Lease {
  paneId: string;
  boxId: string;
  at: number;
}
export const LEASE_SHOWN_MS = 60 * 60_000;
const leaseFile = () => path.join(config.dataDir, 'cloud', 'nomac-leases.json');

export function readLeases(): Record<string, Record<string, Lease>> {
  try {
    const j = JSON.parse(fs.readFileSync(leaseFile(), 'utf8')) as Record<string, Record<string, Lease>>;
    return j && typeof j === 'object' ? j : {};
  } catch {
    return {};
  }
}

export function recordMacLease(macId: string, key: string, action: 'acquire' | 'release', paneId: string, boxId: string, now = Date.now()): void {
  const all = readLeases();
  const mine = { ...all[macId] };
  if (action === 'acquire') mine[key] = { paneId, boxId, at: now };
  else delete mine[key];
  const next = { ...all, [macId]: mine };
  // Forget Macs with no recent lease; the ledger never grows past the last few.
  for (const [id, held] of Object.entries(next)) if (!Object.values(held).some((l) => now - l.at < LEASE_SHOWN_MS)) delete next[id];
  fs.mkdirSync(path.dirname(leaseFile()), { recursive: true });
  const tmp = `${leaseFile()}.${process.pid}.tmp`;
  fs.writeFileSync(tmp, JSON.stringify(next, null, 2), { mode: 0o600 });
  fs.renameSync(tmp, leaseFile());
}

/** What NoMac's `GET /api/v1/mac/sessions` says about one live session (only the fields read here). */
export interface LiveMac {
  id: string;
  state: string;
  purpose?: string;
  created_at?: string;
  ready_at?: string;
  cost?: { accrued_microunits?: number | string };
  activity?: { idle_deadline_at?: string; hard_deadline_at?: string };
}

export type FetchMacs = () => Promise<LiveMac[]>;

/** The real list: the same call `nomac` makes (Bearer key, `NOMAC_API_URL` or nomac.app). Never logs the key. */
export const fetchLiveMacs: FetchMacs = async () => {
  const key = readNomacKey();
  if (!key) return [];
  const base = (process.env.NOMAC_API_URL || 'https://nomac.app').replace(/\/$/, '');
  const res = await fetch(`${base}/api/v1/mac/sessions`, { headers: { authorization: `Bearer ${key}` }, signal: AbortSignal.timeout(8000) });
  if (!res.ok) throw new Error(`NoMac sessions: HTTP ${res.status}`);
  const j = (await res.json()) as { sessions?: unknown };
  return (Array.isArray(j.sessions) ? (j.sessions as LiveMac[]) : []).filter((s) => ['queued', 'provisioning', 'ready'].includes(s.state));
};

const ms = (s?: string) => {
  const t = s ? Date.parse(s) : NaN;
  return Number.isFinite(t) ? t : undefined;
};

export function macInfo(s: LiveMac, attributed: boolean): NomacMacInfo {
  const micro = Number(s.cost?.accrued_microunits);
  const startedAt = ms(s.ready_at) ?? ms(s.created_at);
  const idleStopsAt = ms(s.activity?.idle_deadline_at);
  const stopsAt = ms(s.activity?.hard_deadline_at);
  return {
    id: s.id,
    state: s.state,
    job: s.purpose === 'run',
    ...(startedAt === undefined ? {} : { startedAt }),
    ...(Number.isFinite(micro) ? { costUsd: Math.round(micro / 10_000) / 100 } : {}),
    ...(idleStopsAt === undefined ? {} : { idleStopsAt }),
    ...(stopsAt === undefined ? {} : { stopsAt }),
    attribution: attributed ? 'recorded' : 'unknown',
  };
}

/** One `Machine` row per live Mac; `owner` is filled in by the assembler from the recorded starter. */
export function macMachine(s: LiveMac, attributed: boolean): Machine {
  const mac = macInfo(s, attributed);
  return {
    id: `nomac:${s.id}`,
    kind: 'nomac',
    name: mac.job ? 'NoMac job' : 'NoMac Mac',
    status: s.state === 'ready' ? 'ok' : 'busy',
    detail: `${mac.job ? 'job' : 'Mac'} ${s.id} · ${s.state}`,
    sessions: [],
    actions: [],
    nomac: { running: true, mac },
    ...(mac.costUsd === undefined ? {} : { cost: { spentUsd: mac.costUsd, estimated: true as const } }),
  };
}
