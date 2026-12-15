import { type ChildProcess, execFile, execFileSync } from 'node:child_process';
import { config } from './config.ts';
import { redact } from './redact.ts';

/**
 * The server's exit, and the children it takes with it (docs/API.md "Updates").
 *
 * On 2026-12-11 an update's restart took 95 s: the server had exited, one child ignored `SIGTERM`, and systemd waited its
 * stop timeout. So the server ends its own children before it goes, and the supervisor finds nothing to wait for.
 *
 * - **`shutdown(why, announce?)`** is the only way out once the server runs: an update's restart (`update/service.ts`) and
 *   `SIGTERM` / `SIGINT` (`index.ts`). The apps are told first (the `server-lifecycle` event gets `FLUSH_MS` to be
 *   written), then `stopChildren`, then `process.exit(0)`. Under 3 s with a child that ignores everything.
 * - **`ownChild(child)`** is how a spawn site joins: every child that can outlive a moment (the Agent SDK's Claude, eve,
 *   acpx, host-cli runs, setup and cloud CLIs, terminal shells). What isn't joined isn't touched. Short `execFile` calls
 *   (git, gh, ps) don't join: they carry their own time limit and die on the supervisor's `SIGTERM`.
 * - **herdr is never signalled**: it runs the agents and outlives this process on purpose (`herdr/autostart.ts` doesn't
 *   join). It can still turn up *below* a child (`herdr server` typed in the app's terminal), so a process that is herdr,
 *   and everything under it, is left out by name too.
 * - A child's own processes end with it: what is below it and what is in the process group it leads. Processes a child
 *   left behind on purpose (acpx's queue owner, up to 30 min) are noted while the child is still their parent.
 * - **systemd signals the whole cgroup at once**, so a child (a shell, `eve start`) can be gone before we look, and what it
 *   started hangs under init. The process group still tells whose it is: started by a supervisor, this process leads a
 *   group that holds nothing but itself and its own (`ownGroup`).
 */

/** From the last event to the first signal: enough for the frame to be written. */
const FLUSH_MS = 250;
/** From `SIGTERM` to `SIGKILL`. */
const GRACE_MS = 2000;
const POLL_MS = 100;
const PS_TIMEOUT_MS = 500;
/** How long a group whose leader (a child) has exited still counts as ours without a note. */
const GROUP_MS = 10_000;
const PS = ['-A', '-o', 'pid=,ppid=,pgid=,stat=,lstart=,command='];
const PS_OPTS = { encoding: 'utf8', maxBuffer: 16 * 1024 * 1024, env: { ...process.env, LC_ALL: 'C' } } as const;

export interface Proc {
  pid: number;
  ppid: number;
  pgid: number;
  /** When it started (ms, whole seconds): with the pid, its identity. Linux works it out from the uptime, so ±1 s. */
  started: number;
  command: string;
}
export type ProcTable = Map<number, Proc>;

/** `ps` output → the live processes. A zombie is already dead, only not collected yet. */
export function parsePs(out: string): ProcTable {
  const table: ProcTable = new Map();
  for (const line of out.split('\n')) {
    const m = line.match(/^\s*(\d+)\s+(\d+)\s+(\d+)\s+(\S+)\s+(\S+\s+\S+\s+\d+\s+[\d:]+\s+\d+)\s+(.*)$/);
    if (!m || m[4]!.startsWith('Z')) continue;
    const pid = Number(m[1]);
    table.set(pid, { pid, ppid: Number(m[2]), pgid: Number(m[3]), started: Date.parse(m[5]!), command: m[6]! });
  }
  return table;
}

/** Our own `ps`, in its own table. */
const isPs = (p: Proc) => p.ppid === process.pid && p.command.endsWith(PS.join(' '));

export function isHerdr(command: string, bin: string = config.herdrBin): boolean {
  return /^(\S*\/)?herdr(\s|$)/.test(command) || command === bin || command.startsWith(`${bin} `);
}

/**
 * `roots`, everything below them, and the groups they lead: never herdr or what is under it, never this process, never
 * a group a root is merely in (that is the server's own, or the terminal's). `group`: this process's own group, when it
 * holds only our processes (`ownGroup`).
 */
export function ownedBy(table: ProcTable, roots: readonly number[], group: number | null = null): Proc[] {
  const kids = new Map<number, Proc[]>();
  for (const p of table.values()) kids.set(p.ppid, [...(kids.get(p.ppid) ?? []), p]);
  const leads = new Set(roots);
  const underHerdr = (p: Proc) => {
    const seen = new Set<number>();
    for (let up = table.get(p.ppid); up && !seen.has(up.pid) && !leads.has(up.pid) && up.pid !== process.pid; up = table.get(up.ppid)) {
      if (isHerdr(up.command)) return true;
      seen.add(up.pid);
    }
    return false;
  };
  const found = new Map<number, Proc>();
  const queue = [...table.values()].filter((p) => leads.has(p.pid) || ((leads.has(p.pgid) || p.pgid === group) && !isPs(p) && !underHerdr(p)));
  while (queue.length) {
    const p = queue.shift()!;
    if (p.pid <= 1 || p.pid === process.pid || found.has(p.pid) || isHerdr(p.command)) continue;
    found.set(p.pid, p);
    queue.push(...(kids.get(p.pid) ?? []));
  }
  return [...found.values()];
}

/**
 * This process's group, when launchd or systemd started it: then it leads the group and everything else in it is ours.
 * Started by hand the group can hold others (`npm start`, `| tee`).
 */
function ownGroup(table: ProcTable): number | null {
  const supervised = process.ppid === 1 || process.env.SYSTEMD_EXEC_PID === String(process.pid);
  return supervised && table.get(process.pid)?.pgid === process.pid ? process.pid : null;
}

const children = new Set<ChildProcess>();
/** Groups that outlived the child that led them: its pid → when it exited. */
const orphanGroups = new Map<number, number>();
/** Processes a child left behind: pid → when it started, since nothing here holds that pid for them. */
const leftBehind = new Map<number, number>();

const running = (c: ChildProcess) => c.pid !== undefined && c.exitCode === null && c.signalCode === null;
const same = (table: ProcTable, pid: number, started: number) => Math.abs((table.get(pid)?.started ?? -Infinity) - started) <= 2000;

/** Remember what is under `pid` (or in its group) now, and forget what has gone. In the background; never throws. */
function note(pid: number) {
  execFile('ps', PS, { ...PS_OPTS, timeout: 5000 }, (err, out) => {
    if (err) return;
    const table = parsePs(out);
    for (const [p, started] of leftBehind) if (!same(table, p, started)) leftBehind.delete(p);
    // From what is already known too: a queue owner starts more with each turn.
    for (const p of ownedBy(table, [pid, ...leftBehind.keys()])) if (p.pid !== pid) leftBehind.set(p.pid, p.started);
  });
}

/**
 * This child is the server's to stop on exit. Returns it, so a spawn site wraps its `spawn(...)`.
 * `leaves`: it starts a process that stays after it has exited (acpx's queue owner), up by its first output.
 */
export function ownChild<T extends ChildProcess>(child: T, opts: { leaves?: boolean } = {}): T {
  const pid = child.pid;
  if (pid === undefined) return child; // it didn't start: 'error' follows
  // Not only on 'exit': a site may drop that listener (eve/runtime.ts `stop`).
  for (const c of children) if (!running(c)) children.delete(c);
  children.add(child);
  child.once('exit', () => {
    children.delete(child);
    try {
      process.kill(-pid, 0); // something is left in the group it led (an MCP server that ignored its Claude's end)
      for (const [p, at] of orphanGroups) if (Date.now() - at > GROUP_MS) orphanGroups.delete(p);
      orphanGroups.set(pid, Date.now());
    } catch {
      if (!opts.leaves) return;
    }
    note(pid);
  });
  if (opts.leaves) child.stdout?.once('data', () => note(pid));
  return child;
}

/** Every live process now, or null when `ps` fails. */
export function processTable(): ProcTable | null {
  try {
    return parsePs(execFileSync('ps', PS, { ...PS_OPTS, timeout: PS_TIMEOUT_MS, stdio: ['ignore', 'pipe', 'ignore'] }));
  } catch {
    return null;
  }
}

function signal(pid: number, sig: NodeJS.Signals) {
  try {
    process.kill(pid, sig);
  } catch {
    // already gone
  }
}

/** The program and its first argument: enough to tell what it was, without prompts or tokens in the log. */
const nameOf = (p: Proc) => redact(p.command.split(/\s+/).slice(0, 2).join(' ')).slice(0, 160);

/**
 * `SIGTERM` to every child, `SIGKILL` to what is left after the grace. Blocks on purpose: while the children end, no
 * handler here runs, so a turn cut short isn't written to the chat as a failure and nothing starts a child again.
 * Returns what it had to kill.
 */
export function stopChildren(graceMs = GRACE_MS): Proc[] {
  const deadline = Date.now() + graceMs;
  const roots = [...children].filter(running).map((c) => c.pid!);
  const groups = [...orphanGroups].filter(([, at]) => Date.now() - at < GROUP_MS).map(([pid]) => pid);
  const mine = new Map<number, Proc>();
  const sleeper = new Int32Array(new SharedArrayBuffer(4));
  for (let first = true; ; first = false) {
    const table = processTable();
    const late = Date.now() >= deadline;
    if (table) {
      const noted = [...leftBehind].filter(([pid, started]) => same(table, pid, started)).map(([pid]) => pid);
      // Again each time round: a child may start one more on its way out.
      for (const p of ownedBy(table, [...roots, ...groups, ...noted], ownGroup(table))) {
        if (mine.has(p.pid)) continue;
        mine.set(p.pid, p);
        signal(p.pid, 'SIGTERM');
      }
      const left = [...mine.values()].filter((p) => same(table, p.pid, p.started) && !isHerdr(table.get(p.pid)!.command));
      if (!left.length) return [];
      if (late) {
        for (const p of left) signal(p.pid, 'SIGKILL');
        return left;
      }
    } else {
      // `ps` failed (a machine out of memory): the children themselves are still known, and their pids are still theirs.
      if (first) for (const pid of roots) signal(pid, 'SIGTERM');
      if (late) {
        for (const pid of new Set([...roots, ...mine.keys()])) signal(pid, 'SIGKILL');
        return [...mine.values()];
      }
    }
    Atomics.wait(sleeper, 0, 0, Math.max(1, Math.min(POLL_MS, deadline - Date.now())));
  }
}

let leaving = false;

/** Leave: tell the apps (`announce`, unless the caller already has), let that be written, stop the children, exit. Once. */
export function shutdown(why: string, announce?: () => void) {
  if (leaving) return;
  leaving = true;
  console.log(`[shephrd] ${why}: stopping`);
  try {
    announce?.();
  } catch {
    // The notice is a courtesy.
  }
  setTimeout(() => {
    try {
      const killed = stopChildren();
      if (killed.length) console.log(`[shephrd] killed after ${GRACE_MS / 1000} s: ${killed.map((p) => `${p.pid} (${nameOf(p)})`).join(', ')}`);
    } finally {
      process.exit(0);
    }
  }, FLUSH_MS);
}
