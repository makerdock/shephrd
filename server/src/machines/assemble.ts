import type { LanDevice, Machine, MachineList, MachineOwner, MachineStatus, SystemLoad } from '@shephrd/shared';
import type { Box, BoxProvider } from '../cloud/provider.ts';
import { CliMissingError } from '../cloud/instabox.ts';
import { APP_META, type BoxOwnership, ownershipOf } from '../cloud/lifecycle.ts';
import { boxHourlyUsd, boxSpentTodayUsd, shephrdBoxesTodayUsd, spendWatch } from '../cloud/spend.ts';
import { redact } from '../redact.ts';
import { nomacMachine, type NomacRunner, type NomacSpendDeps } from '../cloud/nomac.ts';
import { capsOf, type CapsContext } from './caps.ts';
import { LEASE_SHOWN_MS, macMachine, type FetchMacs, type Lease, type Starter } from './nomac-macs.ts';

/**
 * `GET /api/machines` (docs/API.md "Machines"): one read of every source, assembled into a `MachineList`. Pure over its
 * deps, so the tests give it a fake provider, devices and NoMac runner. Each source fails soft: a throw or a timeout
 * leaves that source's machines out and adds one line to `notes`; the server row is always there.
 */

export interface MachineDeps {
  server: () => { id: string; name: string };
  herdrConnected: () => boolean;
  load: () => SystemLoad;
  /** The live spawned Sessions: Orchestrator id, and its box when it runs in one (null: a local worktree). */
  sessions: () => SessionRef[];
  /** Boxes a live cloud Worker pane is attached to. */
  workerBoxes: () => string[];
  /** The same Workers with their pane and their parent Session's pane, to name the Session a Worker's box belongs to. */
  workerParents?: () => { boxId: string; paneId: string; parentPaneId: string }[];
  /** A Workspace's name from its herdr id (a box's `shephrd_workspace` label), for a box whose Session is gone. */
  workspaceName?: (id: string) => string | null;
  /** NoMac's live Macs and jobs, and who ran `nomac start` for each (`nomac-macs.ts`); absent: no per-Mac rows. */
  nomacMacs?: FetchMacs;
  nomacStarters?: () => Record<string, Starter>;
  /** Who holds a lease on each Mac (`nomac_lease` calls); absent: the rows don't name holders. */
  nomacLeases?: () => Record<string, Record<string, Lease>>;
  devices: () => LanDevice[];
  cloud: {
    provider: Pick<BoxProvider, 'list' | 'spentToday'>;
    /** Settings → Instabox switch: when off and the CLI is missing, the cloud is simply not set up (no note). */
    enabled: () => boolean;
    capUsd: () => number;
  };
  nomac: NomacRunner;
  /** This instance's id; a box with another id, or none, is shown as "not ours" (never swept). Absent: not marked. */
  instanceId?: () => string;
  /** Whether this instance's own data dir records the box (made before labels existed): then it is ours. */
  recorded?: (boxId: string) => boolean;
  /** Whether box activity leases have an Instabox REST credential; absent: not checked. */
  leaseCredential?: () => boolean;
  /** NoMac's daily cap and credit used today; absent: the row shows credit only. */
  nomacSpend?: NomacSpendDeps;
  /** Facts for `capsOf` (host os, slots, CLI logins, what a LAN Mac reports); absent: no caps on the rows. */
  capsFacts?: () => Omit<CapsContext, 'boxUsdPerHour' | 'dailyBudgetLeftUsd' | 'now'>;
  now: () => number;
  /** Per-source budget; a slower source counts as failed. Default 10 s. */
  timeoutMs?: number;
}

/** A live spawned Session, with the words the Machines page shows for it. */
export interface SessionRef {
  id: string;
  box: string | null;
  title?: string | null;
  workspaceName?: string | null;
  branch?: string | null;
  /** Every pane of its tab (Lead and Co-located agents). */
  panes?: string[];
}

type Soft<T> = { ok: true; value: T } | { ok: false; error: unknown };

async function soft<T>(fn: () => T | Promise<T>, ms: number): Promise<Soft<T>> {
  let timer: NodeJS.Timeout | undefined;
  const timeout = new Promise<never>((_, reject) => {
    timer = setTimeout(() => reject(new Error(`timed out after ${Math.round(ms / 1000)} s`)), ms);
  });
  try {
    return { ok: true, value: await Promise.race([Promise.resolve().then(fn), timeout]) };
  } catch (error) {
    return { ok: false, error };
  } finally {
    clearTimeout(timer);
  }
}

const why = (e: unknown) => redact((e as Error)?.message ?? String(e)).split('\n')[0]!.slice(0, 160);
const gb = (b: number) => `${(b / 1_073_741_824).toFixed(b < 10 * 1_073_741_824 ? 1 : 0)} GB`;

/** "just now", "5 min ago", "3 h ago", "2 days ago" (and "in 12 days" for a future time). */
export function relative(at: number, now: number): string {
  const d = Math.abs(now - at);
  const n = d < 60_000 ? null : d < 3_600_000 ? `${Math.round(d / 60_000)} min` : d < 86_400_000 ? `${Math.round(d / 3_600_000)} h` : `${Math.round(d / 86_400_000)} day${Math.round(d / 86_400_000) === 1 ? '' : 's'}`;
  if (!n) return 'just now';
  return at > now ? `in ${n}` : `${n} ago`;
}

function serverMachine(deps: MachineDeps, load: SystemLoad | null, sessions: string[]): Machine {
  const { id, name } = deps.server();
  const herdr = deps.herdrConnected();
  const level = load?.level ?? 'ok';
  const status: MachineStatus = !herdr ? 'unreachable' : load?.manualPause ? 'paused' : level;
  const bits = !herdr ? ["herdr isn't connected"] : [];
  if (load) {
    bits.push(`load ${load.cpu.perCore.toFixed(1)}×/core`);
    if (load.disk.totalBytes) bits.push(`${gb(load.disk.freeBytes)} free`);
    if (load.manualPause) bits.push('Pause all is on');
  } else bits.push('load unread');
  return {
    id,
    kind: 'server',
    name,
    status,
    detail: bits.join(' · '),
    sessions,
    actions: [],
    server: {
      herdrConnected: herdr,
      load: { level, perCore: load?.cpu.perCore ?? 0, cores: load?.cpu.cores ?? 0, manualPause: load?.manualPause ?? false },
      disk: { freeBytes: load?.disk.freeBytes ?? 0, totalBytes: load?.disk.totalBytes ?? 0 },
      memory: load?.memory ?? null,
    },
  };
}

function deviceMachine(d: LanDevice, now: number): Machine {
  const expired = now >= d.expiresAt;
  const moved = !expired && d.needsRepairAt != null;
  const kind = d.scope === 'full' ? 'Mac' : 'phone';
  const seen = d.lastSeenAt == null ? 'never connected' : `seen ${relative(d.lastSeenAt, now)}`;
  return {
    id: `device:${d.id}`,
    kind: 'device',
    name: d.name,
    status: expired || moved ? 'needs-repair' : 'ok',
    detail: moved ? `${kind} · address changed: re-pair` : expired ? `${kind} · pairing expired ${relative(d.expiresAt, now)}: pair it again` : `${kind} · ${seen} · expires ${relative(d.expiresAt, now)}`,
    sessions: [],
    actions: expired ? [] : ['revoke'],
    device: { scope: d.scope, lastSeenAt: d.lastSeenAt, expiresAt: d.expiresAt },
  };
}

const BOX_STATUS: Record<string, MachineStatus> = { running: 'ok', creating: 'busy', paused: 'paused', stopped: 'paused' };

/** The box's estimated cost today (`cost`), or nothing when its age is unknown. Always marked estimated. */
function estimate(b: Box, now: number): Pick<Machine, 'cost'> | Record<string, never> {
  const spentUsd = boxSpentTodayUsd(b, now);
  if (spentUsd == null) return {};
  return { cost: { spentUsd, ...(b.state === 'running' ? { perHourUsd: boxHourlyUsd() } : {}), estimated: true } };
}

function ownerOf(s: SessionRef, role: MachineOwner['role']): MachineOwner {
  return { sessionId: s.id, workspaceName: s.workspaceName ?? null, sessionTitle: s.title ?? null, branch: s.branch ?? null, role };
}

function boxMachine(b: Box, owners: string[], workerAlive: boolean, now: number, owner: MachineOwner | null, workspaceName: string | null, own: BoxOwnership = 'ours'): Machine {
  const worker = b.meta.shephrd_role === 'worker';
  const orphan = own === 'ours' && owners.length === 0 && !workerAlive;
  const status = BOX_STATUS[b.state] ?? 'unreachable';
  const who = own === 'foreign' ? "not ours: another Shephrd instance's box, never swept here" : own === 'untagged' ? 'not ours: no instance label, never swept; delete it by hand if unwanted' : orphan ? 'orphan: no Session owns it' : worker ? "a Session's Worker" : owners.length === 1 ? '1 Session' : `${owners.length} Sessions`;
  return {
    id: `box:${b.id}`,
    kind: 'box',
    name: b.name || b.id,
    status,
    detail: `${b.state} · ${who}`,
    sessions: owners,
    // Stop only a running box; resume a paused or stopped one; delete either. The routes re-check the box is Shephrd's.
    actions: own === 'foreign' ? [] : b.state === 'running' ? ['stop', 'delete'] : b.state === 'paused' || b.state === 'stopped' ? ['resume', 'delete'] : ['delete'],
    ...(estimate(b, now)),
    ...(owner ? { owner } : {}),
    box: { state: b.state, ownerSessionId: owners[0] ?? null, orphan, worker, ...(workspaceName ? { workspaceName } : {}) },
  };
}

/** The Session a pane belongs to: its own tab (a Session) or its parent's tab (a Worker); null when that Session is gone. */
function ownerOfPane(paneId: string, sessions: SessionRef[], workers: { paneId: string; parentPaneId: string }[]): MachineOwner | null {
  const own = sessions.find((s) => s.panes?.includes(paneId));
  if (own) return ownerOf(own, 'session');
  const w = workers.find((x) => x.paneId === paneId);
  const parent = w && sessions.find((s) => s.panes?.includes(w.parentPaneId));
  return parent ? ownerOf(parent, 'worker') : null;
}

export async function assembleMachines(deps: MachineDeps): Promise<MachineList> {
  const ms = deps.timeoutMs ?? 10_000;
  const now = deps.now();
  const notes: string[] = [];

  const sessionsR = await soft(deps.sessions, ms);
  const sessions = sessionsR.ok ? sessionsR.value : [];
  if (!sessionsR.ok) notes.push(`Sessions: ${why(sessionsR.error)}`);

  const [loadR, devicesR, boxesR, spentR, workersR, nomacR, workerParentsR, macsR] = await Promise.all([
    soft(deps.load, ms),
    soft(deps.devices, ms),
    soft(() => deps.cloud.provider.list({ [APP_META]: '1' }), ms),
    soft(() => deps.cloud.provider.spentToday(), ms),
    soft(deps.workerBoxes, ms),
    soft(() => nomacMachine(deps.nomac, deps.nomacSpend), ms),
    soft(() => deps.workerParents?.() ?? [], ms),
    soft(async () => (deps.nomacMacs ? await deps.nomacMacs() : []), ms),
  ]);

  if (!loadR.ok) notes.push(`Load: ${why(loadR.error)}`);
  const machines: Machine[] = [serverMachine(deps, loadR.ok ? loadR.value : null, sessions.filter((s) => !s.box).map((s) => s.id))];

  if (devicesR.ok) machines.push(...devicesR.value.filter((d) => d.revokedAt == null).map((d) => deviceMachine(d, now)));
  else notes.push(`Paired devices: ${why(devicesR.error)}`);

  let shephrdToday: number | null = null;
  const cliMissing = !boxesR.ok && boxesR.error instanceof CliMissingError;
  const cloudOn = deps.cloud.enabled() || boxesR.ok;
  if (boxesR.ok) {
    const workers = new Set(workersR.ok ? workersR.value : []);
    if (!workersR.ok) notes.push(`Cloud Workers: ${why(workersR.error)}`);
    const mine = boxesR.value.filter((x) => x.state !== 'gone');
    shephrdToday = shephrdBoxesTodayUsd(mine, now);
    const parents = workerParentsR.ok ? workerParentsR.value : [];
    const first = machines.length;
    for (const b of mine) {
      const owners = sessions.filter((s) => s.box === b.id).map((s) => s.id);
      const own = sessions.find((s) => s.box === b.id);
      const w = parents.find((p) => p.boxId === b.id);
      const parent = w && sessions.find((s) => s.panes?.includes(w.parentPaneId));
      const owner = own ? ownerOf(own, 'session') : parent ? ownerOf(parent, 'worker') : null;
      // Without the Worker list a Worker's box would read as an orphan; call it owned rather than guess.
      machines.push(boxMachine(b, owners, workers.has(b.id) || (!workersR.ok && b.meta.shephrd_role === 'worker'), now, owner, b.meta.shephrd_workspace ? (deps.workspaceName?.(b.meta.shephrd_workspace) ?? null) : null, deps.instanceId ? ownershipOf(b, deps.instanceId(), deps.recorded) : 'ours'));
    }
    // Each Session's cost today: its own box plus its Workers' boxes.
    const perSession = new Map<string, number>();
    for (const m of machines.slice(first)) if (m.owner && m.cost?.spentUsd != null) perSession.set(m.owner.sessionId, (perSession.get(m.owner.sessionId) ?? 0) + m.cost.spentUsd);
    for (const m of machines.slice(first)) if (m.owner && perSession.has(m.owner.sessionId)) m.owner.sessionTodayUsd = Math.round(perSession.get(m.owner.sessionId)! * 100) / 100;
  } else if (deps.cloud.enabled() || !cliMissing) {
    notes.push(`Instabox: ${why(boxesR.error)}`);
  }

  if (cloudOn && deps.leaseCredential && !deps.leaseCredential()) {
    notes.push('Instabox: no API key for box activity leases, so idle boxes may pause under a working Session (set INSTABOX_API_KEY or sign the CLI in with an API key)');
  }

  let spend: MachineList['spend'];
  if (cloudOn) {
    spend = { capUsd: deps.cloud.capUsd() };
    if (spentR.ok && spentR.value != null) {
      spend.instaboxAccountTodayUsd = spentR.value;
      spendWatch.note(spentR.value, spend.capUsd!, now);
    }
    if (shephrdToday != null) spend.shephrdBoxesTodayUsd = shephrdToday;
    else if (!spentR.ok && boxesR.ok) notes.push(`Instabox spend: ${why(spentR.error)}`);
  }

  if (nomacR.ok) {
    if (nomacR.value) {
      machines.push(nomacR.value);
      if (macsR.ok) {
        const starters = deps.nomacStarters?.() ?? {};
        for (const mac of macsR.value) {
          const st = starters[mac.id];
          const owner = st && ownerOfPane(st.paneId, sessions, workerParentsR.ok ? workerParentsR.value : []);
          const m = macMachine(mac, !!owner);
          if (owner) m.owner = owner;
          const holders = Object.entries(deps.nomacLeases?.()[mac.id] ?? {})
            .filter(([, l]) => now - l.at < LEASE_SHOWN_MS)
            .map(([key, l]) => ownerOfPane(l.paneId, sessions, workerParentsR.ok ? workerParentsR.value : [])?.sessionTitle ?? key);
          if (holders.length) m.detail += ` · leased by ${[...new Set(holders)].join(', ')}`;
          machines.push(m);
        }
      } else notes.push(`NoMac Macs: ${why(macsR.error)}`);
    }
  } else notes.push(`NoMac: ${why(nomacR.error)}`);

  if (deps.capsFacts) {
    const facts = deps.capsFacts();
    const left = spend?.capUsd != null && spend.instaboxAccountTodayUsd != null ? Math.max(0, Math.round((spend.capUsd - spend.instaboxAccountTodayUsd) * 100) / 100) : null;
    const ctx: CapsContext = { ...facts, boxUsdPerHour: boxHourlyUsd(), dailyBudgetLeftUsd: left, now };
    for (const m of machines) Object.assign(m, capsOf(m, ctx) ?? {});
  }

  const { id, name } = deps.server();
  return { serverId: id, serverName: name, generatedAt: now, machines, ...(spend ? { spend } : {}), notes };
}
