import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import type { LoadThresholds, OrphanProcess } from '@shephrd/shared';
import { heavyLabel, INTERPRETERS, paneOf, type PsRow } from './sample.ts';

const run = promisify(execFile);

/**
 * Orphaned heavy work: builds and test runs no live agent can be asked to pause (docs/API.md "Load guard").
 *
 * A full `node --test` run once went on for 22 hours at ~480 % CPU in a scratch copy of a long-closed Session: its
 * shell had exited (parent launchd) and its `HERDR_PANE_ID` named a pane that was gone, so the pause message had
 * nowhere to go. The guard now flags such a process group on a `system:orphan:<pgid>` card with a Stop the user clicks.
 *
 * - `heavyGroups` (pure, from the sampler's one `ps`): heavy processes grouped by process group, with the group's
 *   topmost process (walk up while the parent is in the same group), its parent, its age, and the panes its members
 *   carry. Simulators are left out (CoreSimulator launches them, so they never carry a pane and always have launchd
 *   above them; the `system:simulators` card covers them), and so are interpreters that are only busy (a dev server),
 *   not running tests or a build. The server's own process group is never a candidate.
 * - `findOrphans` (pure): a group running at least `orphanMinAgeSec` at `orphanMinCpu` or more is orphaned when a pane
 *   it carries is no longer live (`pane-gone`), or it carries none and its top process's parent is launchd (`launchd`).
 *   A group with any live pane is that agent's (the guard can pause it). While the live panes are unknown (no fleet
 *   yet), only the `launchd` rule applies.
 * - `liveProcs`: `describe` (the top process's `lstart`, command and cwd), `identity` (checked again right before Stop,
 *   so a reused pid is never signalled), `selfPgid`, `signal`. Nothing here signals anything on its own: only
 *   `LoadGuard.stopOrphan`, from the card's Stop.
 */

/** One heavy process group, before the guard knows which panes are live. */
export interface HeavyGroup {
  pgid: number;
  /** Its topmost process (whose parent is outside the group), and that parent. */
  pid: number;
  ppid: number;
  /** The heaviest member's label (`node --test`, `swift-frontend`…). */
  label: string;
  cpu: number;
  rssBytes: number;
  processes: number;
  /** The top process's age, seconds. */
  elapsedSec: number;
  /** `HERDR_PANE_ID`s its heavy members carry. */
  paneIds: string[];
}

const NOT_WORK = new Set(['launchd_sim', 'Simulator']);

export function heavyGroups(rows: PsRow[], cand: PsRow[], env: Map<number, string>, selfPid: number): HeavyGroup[] {
  const byPid = new Map(rows.map((r) => [r.pid, r]));
  const selfPgid = byPid.get(selfPid)?.pgid;
  const groups = new Map<number, { members: { row: PsRow; label: string }[]; panes: Set<string> }>();
  for (const r of cand) {
    if (r.pgid === undefined || r.pgid <= 1 || r.pgid === selfPgid || r.pid === selfPid) continue;
    if (NOT_WORK.has(r.name) || r.cpu < 1) continue;
    const label = heavyLabel(r, env.get(r.pid));
    // A busy interpreter with no test or build args (a dev server, the user's REPL) is not work an agent left behind.
    if (!label || (label === r.name && INTERPRETERS.has(r.name))) continue;
    let g = groups.get(r.pgid);
    if (!g) groups.set(r.pgid, (g = { members: [], panes: new Set() }));
    g.members.push({ row: r, label });
    const pane = paneOf(env.get(r.pid) ?? '');
    if (pane) g.panes.add(pane);
  }
  const out: HeavyGroup[] = [];
  for (const [pgid, g] of groups) {
    const heaviest = g.members.reduce((a, b) => (b.row.cpu > a.row.cpu ? b : a));
    let top = heaviest.row;
    for (let hops = 0; hops < 64; hops++) {
      const parent = top.ppid !== undefined ? byPid.get(top.ppid) : undefined;
      if (!parent || parent.pgid !== pgid) break;
      top = parent;
    }
    out.push({
      pgid,
      pid: top.pid,
      ppid: top.ppid ?? -1,
      label: heaviest.label,
      cpu: Math.round(g.members.reduce((n, m) => n + m.row.cpu, 0)),
      rssBytes: g.members.reduce((n, m) => n + m.row.rssBytes, 0),
      processes: g.members.length,
      elapsedSec: top.elapsedSec ?? 0,
      paneIds: [...g.panes],
    });
  }
  return out.sort((a, b) => b.cpu - a.cpu);
}

/** The groups no live agent owns. `livePanes` null: the fleet isn't known yet, so only the launchd rule applies. */
export function findOrphans(groups: HeavyGroup[], livePanes: Set<string> | null, t: Pick<LoadThresholds, 'orphanMinAgeSec' | 'orphanMinCpu'>): { group: HeavyGroup; why: OrphanProcess['why'] }[] {
  const out: { group: HeavyGroup; why: OrphanProcess['why'] }[] = [];
  for (const g of groups) {
    if (g.cpu < t.orphanMinCpu || g.elapsedSec < t.orphanMinAgeSec) continue;
    if (livePanes && g.paneIds.some((p) => livePanes.has(p))) continue;
    if (g.paneIds.length && livePanes) out.push({ group: g, why: 'pane-gone' });
    else if (!g.paneIds.length && g.ppid === 1) out.push({ group: g, why: 'launchd' });
  }
  return out;
}

/** "45 min", "22 h", "3 d". */
export function duration(sec: number): string {
  if (sec < 3600) return `${Math.max(1, Math.round(sec / 60))} min`;
  if (sec < 48 * 3600) return `${Math.floor(sec / 3600)} h`;
  return `${Math.floor(sec / 86400)} d`;
}

export interface ProcDetails {
  startedAt: string | null;
  command: string;
  cwd: string | null;
}

/** What the guard needs from the OS for orphans. Injected, so tests use a stub and never signal a real process. */
export interface OrphanProcs {
  describe(pids: number[]): Promise<Map<number, ProcDetails>>;
  /** The pid's group and `lstart` right now; null when it is gone. */
  identity(pid: number): Promise<{ pgid: number; startedAt: string } | null>;
  selfPgid(): Promise<number | null>;
  /** `process.kill(target, 'SIGTERM')`: a negative target is a process group. */
  signal(target: number): void;
}

/** `ps -ww -o pid=,pgid=,lstart=,command= -p …` → pid → details (the 5-token `lstart` is "Wed Nov 25 16:58:42 2026"). */
export function parseDescribe(out: string): Map<number, { pgid: number; startedAt: string; command: string }> {
  const m = new Map<number, { pgid: number; startedAt: string; command: string }>();
  for (const line of out.split('\n')) {
    const r = /^\s*(\d+)\s+(\d+)\s+(\w{3}\s+\w{3}\s+\d+\s+[\d:]+\s+\d{4})\s*(.*)$/.exec(line);
    if (r) m.set(Number(r[1]), { pgid: Number(r[2]), startedAt: r[3]!.replace(/\s+/g, ' '), command: r[4]!.trim() });
  }
  return m;
}

async function quiet(cmd: string, args: string[]): Promise<string> {
  try {
    return (await run(cmd, args, { timeout: 5000, maxBuffer: 4 * 1024 * 1024 })).stdout;
  } catch (err) {
    // `ps -p` exits 1 when some pid is gone but still prints the others.
    return (err as { stdout?: string }).stdout ?? '';
  }
}

export const liveProcs: OrphanProcs = {
  async describe(pids) {
    const out = new Map<number, ProcDetails>();
    if (!pids.length) return out;
    const ps = parseDescribe(await quiet('ps', ['-ww', '-o', 'pid=,pgid=,lstart=,command=', '-p', pids.join(',')]));
    for (const pid of pids) {
      const d = ps.get(pid);
      const lsof = await quiet('lsof', ['-a', '-d', 'cwd', '-p', String(pid), '-Fn']);
      const cwd = /^n(.+)$/m.exec(lsof)?.[1] ?? null;
      out.set(pid, { startedAt: d?.startedAt ?? null, command: (d?.command ?? '').slice(0, 200), cwd });
    }
    return out;
  },
  async identity(pid) {
    const d = parseDescribe(await quiet('ps', ['-o', 'pid=,pgid=,lstart=', '-p', String(pid)])).get(pid);
    return d ? { pgid: d.pgid, startedAt: d.startedAt } : null;
  },
  async selfPgid() {
    const n = Number((await quiet('ps', ['-o', 'pgid=', '-p', String(process.pid)])).trim());
    return Number.isFinite(n) && n > 0 ? n : null;
  },
  signal(target) {
    process.kill(target, 'SIGTERM');
  },
};
