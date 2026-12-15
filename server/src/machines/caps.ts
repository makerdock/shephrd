import type { CliLogin, Machine, MachineCapacity, MachineCaps, MachineHealth, MachineOs, Need } from '@shephrd/shared';
import { NEEDS } from '@shephrd/shared';

/**
 * The capability model (placement phase 0): what each machine kind can do, derived from the `Machine` row plus facts the
 * caller reads. Pure: no load guard, spend or slots import, so the tests pass facts in. Nothing places on it yet
 * (`chooseRunner` is untouched); it is shown on the Machines page and returned by `GET /api/machines`.
 */

/** Facts about the server's own host, read by `routes.ts` (`liveMachineDeps`). */
export interface ServerFacts {
  os: MachineOs;
  arch: string | null;
  slots: { limit: number; used: number } | null;
  /** host_cli logins when known; a CLI not listed reads `absent`. */
  clis?: Partial<Record<'gh' | 'railway' | 'vercel', CliLogin>>;
  xcode?: boolean;
  simulator?: boolean;
  gpu?: boolean;
}

/** What a LAN Mac reports about itself; a field it doesn't report reads false. */
export interface DeviceReport {
  os?: MachineOs;
  arch?: string;
  xcode?: boolean;
  simulator?: boolean;
}

export interface CapsContext {
  server: ServerFacts;
  /** Boxes: cost per running hour (cloud spend module) and what's left of today's cap. */
  boxUsdPerHour: number | null;
  dailyBudgetLeftUsd: number | null;
  deviceReports?: Record<string, DeviceReport>;
  now: number;
}

export interface MachineCapsOut {
  caps: MachineCaps;
  capacity: MachineCapacity;
  health: MachineHealth;
}

const NO_CLIS = { gh: 'absent', railway: 'absent', vercel: 'absent' } as const;
const gb = (bytes: number | undefined) => (bytes ? Math.round((bytes / 1_073_741_824) * 10) / 10 : null);
const loadOf = (m: Machine): MachineCapacity['load'] => (m.status === 'busy' || m.status === 'overloaded' ? m.status : 'ok');

const BASE: MachineCaps = { os: 'unknown', arch: null, tags: [], agentHost: false, xcode: false, simulator: false, clis: NO_CLIS, nomacAccess: false, gpu: false, diskFreeGb: null, trust: 'own' };

/** Caps, capacity and health for a machine, or null for a kind with none (`ssh`, never produced today). */
export function capsOf(m: Machine, ctx: CapsContext): MachineCapsOut | null {
  const reachable = m.status !== 'unreachable';
  switch (m.kind) {
    case 'server': {
      const f = ctx.server;
      return {
        caps: { ...BASE, os: f.os, arch: f.arch, tags: ['local'], agentHost: true, xcode: f.xcode ?? false, simulator: f.simulator ?? false, clis: { ...NO_CLIS, ...f.clis }, gpu: f.gpu ?? false, diskFreeGb: gb(m.server?.disk.freeBytes), trust: 'own' },
        capacity: { slots: f.slots?.limit ?? null, used: f.slots?.used ?? null, load: m.server?.load.level ?? 'ok', usdPerHour: null, dailyBudgetLeftUsd: null },
        health: { reachable, lastSeen: ctx.now, protocol: 'local' },
      };
    }
    case 'box':
      return {
        // A box runs Claude Code only, clones a GitHub origin, and is deleted after use.
        caps: { ...BASE, os: 'linux', arch: null, tags: ['cloud', 'github-origin', 'claude-only'], agentHost: true, trust: 'ephemeral' },
        capacity: { slots: null, used: null, load: loadOf(m), usdPerHour: ctx.boxUsdPerHour, dailyBudgetLeftUsd: ctx.dailyBudgetLeftUsd },
        health: { reachable, lastSeen: ctx.now, protocol: 'instabox' },
      };
    case 'nomac':
      // A build target, never a Session host: `agentHost` is false.
      return {
        caps: { ...BASE, os: 'macos', arch: 'arm64', tags: ['cloud', 'build-only'], agentHost: false, xcode: true, simulator: true, nomacAccess: true, trust: 'provider' },
        capacity: { slots: null, used: null, load: loadOf(m), usdPerHour: null, dailyBudgetLeftUsd: m.nomac?.capUsd != null ? Math.max(0, Math.round((m.nomac.capUsd - (m.nomac.spentTodayUsd ?? 0)) * 100) / 100) : null },
        health: { reachable, lastSeen: ctx.now, protocol: 'nomac' },
      };
    case 'device': {
      const d = m.device;
      const mac = d?.scope === 'full';
      const rep = ctx.deviceReports?.[m.id.replace(/^device:/, '')] ?? {};
      return {
        caps: { ...BASE, os: rep.os ?? (mac ? 'macos' : 'ios'), arch: rep.arch ?? null, tags: ['lan'], agentHost: false, xcode: rep.xcode ?? false, simulator: rep.simulator ?? false, trust: 'own' },
        capacity: { slots: null, used: null, load: 'ok', usdPerHour: null, dailyBudgetLeftUsd: null },
        health: { reachable: reachable && m.status !== 'needs-repair', lastSeen: d?.lastSeenAt ?? null, protocol: 'lan' },
      };
    }
    default:
      return null;
  }
}

/** `needs` for `spawn_session`: accepted and logged, never used to place. Unknown values are an error naming the valid ones. */
export function parseNeeds(raw: unknown): { ok: true; needs: Need[] } | { ok: false; error: string } {
  if (raw == null) return { ok: true, needs: [] };
  if (!Array.isArray(raw)) return { ok: false, error: `needs must be a list of: ${NEEDS.join(', ')}` };
  const bad = raw.filter((n) => !(NEEDS as readonly unknown[]).includes(n));
  if (bad.length) return { ok: false, error: `unknown need ${bad.map((b) => JSON.stringify(b)).join(', ')}; valid: ${NEEDS.join(', ')}` };
  return { ok: true, needs: [...new Set(raw as Need[])] };
}

/** The line appended to the runner reason so the audit trail shows what was asked. */
export const needsNote = (needs: Need[]) => (needs.length ? ` [needs: ${needs.join(', ')}; recorded, not used to place yet]` : '');
