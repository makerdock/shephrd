import { execFile } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { promisify } from 'node:util';
import { SESSION_ID } from './folders.ts';

/**
 * Who is using Claude Code scratch right now, on the whole machine: Shephrd's agents and the Claude Code the user runs
 * anywhere else. A reader that can't tell answers null, and then nothing is deleted.
 *
 * - Session ids: Claude Code's own registry (`~/.claude/sessions/<pid>.json`, one per interactive session, current id),
 *   the ids in command lines (`--resume <id>`), and on Linux `CLAUDE_CODE_SESSION_ID`, which its children carry.
 * - Paths: working folders, open files and command lines (Linux `/proc`; macOS `lsof` and `ps`).
 * - A Claude Code process none of this names a session for (`claude -p`) protects every folder of its working directory.
 */
export interface ScratchUses {
  sessions: Set<string>;
  /** Working folders, open files, command lines. */
  paths: string[];
  /** Where Claude Code processes with no known session run. */
  unknownCwds: string[];
}

export interface Proc {
  pid: number;
  /** Arguments joined by spaces. */
  command: string;
  cwd: string | null;
  files: string[];
  /** `CLAUDE_CODE_SESSION_ID`, where the platform lets us read it. */
  session: string | null;
}

const run = promisify(execFile);
const IDS = /[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/g;
/** `claude`, its versioned binary, or the Agent SDK's, as the program or the script node runs. */
const CLAUDE = /^(?:\S*\/)?claude(?=\s|$)|^\S*\/claude\/versions\/|^(?:\S+\s+)?\S*@anthropic-ai\/claude-(?:code|agent-sdk)\S*/;

/** Pure: the uses in a process list. `registry`: pid → its current session id. */
export function usesOf(procs: Proc[], registry: Map<number, string>): ScratchUses {
  const out: ScratchUses = { sessions: new Set(registry.values()), paths: [], unknownCwds: [] };
  for (const p of procs) {
    out.paths.push(p.command, ...p.files, ...(p.cwd ? [p.cwd] : []));
    for (const id of p.command.match(IDS) ?? []) out.sessions.add(id);
    if (p.session) out.sessions.add(p.session);
    if (!CLAUDE.test(p.command) || registry.has(p.pid)) continue;
    // It keeps its session's `tasks` folder open, which names the session. Its command line may name an older one.
    if (p.files.some((f) => /\/claude-\d+\/-[^/]*\/[0-9a-f-]{36}(\/|$)/.test(f))) continue;
    out.unknownCwds.push(p.cwd ?? '/');
  }
  return out;
}

/** Claude Code's registry of running sessions. A record whose process is gone (or is another one by now) is left out. */
export function readRegistry(dir = path.join(os.homedir(), '.claude', 'sessions')): Map<number, string> {
  const out = new Map<number, string>();
  let files: string[];
  try {
    files = fs.readdirSync(dir).filter((f) => /^\d+\.json$/.test(f));
  } catch {
    return out;
  }
  for (const f of files) {
    try {
      const r = JSON.parse(fs.readFileSync(path.join(dir, f), 'utf8')) as { sessionId?: unknown; procStart?: unknown; pidDomain?: unknown };
      const pid = Number(f.slice(0, -5));
      if (typeof r.sessionId === 'string' && SESSION_ID.test(r.sessionId) && alive(pid, r.procStart, r.pidDomain)) out.set(pid, r.sessionId);
    } catch {
      // Half-written or gone: its process still counts, as one with no known session.
    }
  }
  return out;
}

function alive(pid: number, start: unknown, domain: unknown): boolean {
  if (process.platform === 'linux' && typeof domain === 'string') {
    // Written in another container: its pid means nothing here, so it stays protected.
    const ns = domain.slice(domain.lastIndexOf('pid:['));
    if (ns.startsWith('pid:[') && ns !== fs.readlinkSync('/proc/self/ns/pid')) return true;
  }
  try {
    process.kill(pid, 0);
  } catch (err) {
    return (err as NodeJS.ErrnoException).code === 'EPERM';
  }
  if (process.platform !== 'linux' || typeof start !== 'string') return true;
  try {
    // Field 22 of /proc/<pid>/stat, counted after the parenthesised name.
    const stat = fs.readFileSync(`/proc/${pid}/stat`, 'utf8');
    return stat.slice(stat.lastIndexOf(')') + 2).split(' ')[19] === start;
  } catch {
    return false;
  }
}

/** Every process on Linux. Another user's shows its command line only; it can't be in a 0700 folder unless it is root. */
export function readLinuxProcs(proc = '/proc'): Proc[] {
  const out: Proc[] = [];
  for (const name of fs.readdirSync(proc).filter((n) => /^\d+$/.test(n))) {
    const at = path.join(proc, name);
    const read = <T>(fn: () => T, none: T): T => {
      try {
        return fn();
      } catch {
        return none;
      }
    };
    const command = read(() => fs.readFileSync(path.join(at, 'cmdline'), 'utf8').split('\0').join(' ').trim(), '');
    const cwd = read<string | null>(() => fs.readlinkSync(path.join(at, 'cwd')), null);
    const files = read(() => fs.readdirSync(path.join(at, 'fd')), []).map((fd) => read(() => fs.readlinkSync(path.join(at, 'fd', fd)), '')).filter((f) => f.startsWith('/'));
    const session = read<string | null>(() => /(?:^|\0)CLAUDE_CODE_SESSION_ID=([0-9a-f-]{36})(?:\0|$)/.exec(fs.readFileSync(path.join(at, 'environ'), 'utf8'))?.[1] ?? null, null);
    if (command || cwd) out.push({ pid: Number(name), command, cwd, files, session });
  }
  return out;
}

/** `ps -o pid=,command=` and `lsof -Fpfn` output → processes (macOS). */
export function parseMacProcs(ps: string, lsof: string): Proc[] {
  const byPid = new Map<number, Proc>();
  for (const line of ps.split('\n')) {
    const m = /^\s*(\d+)\s+(.*)$/.exec(line);
    if (m) byPid.set(Number(m[1]), { pid: Number(m[1]), command: m[2]!, cwd: null, files: [], session: null });
  }
  let cur: Proc | undefined;
  let fd = '';
  for (const line of lsof.split('\n')) {
    const v = line.slice(1);
    if (line[0] === 'p') cur = byPid.get(Number(v));
    else if (line[0] === 'f') fd = v;
    else if (line[0] === 'n' && cur && v.startsWith('/')) {
      if (fd === 'cwd') cur.cwd = v;
      else cur.files.push(v);
    }
  }
  return [...byPid.values()];
}

async function readMacProcs(): Promise<Proc[]> {
  const opts = { maxBuffer: 64 * 1024 * 1024 };
  const ps = (await run('ps', ['-axww', '-o', 'pid=,command='], { ...opts, timeout: 15_000 })).stdout;
  // lsof exits 1 when it couldn't read some process and still prints the rest; cut off by the time limit, it is no answer.
  const lsof = await run('/usr/sbin/lsof', ['-n', '-P', '-w', '-a', '-u', String(process.getuid!()), '-Fpfn'], { ...opts, timeout: 60_000 }).then(
    (r) => r.stdout,
    (err: { stdout?: string; killed?: boolean; code?: unknown }) => (err.killed || typeof err.code !== 'number' ? '' : (err.stdout ?? '')),
  );
  return parseMacProcs(ps, lsof);
}

/** The live answer, or null when it can't be told (an unsupported platform, or a list without this very process). */
export async function readUses(): Promise<ScratchUses | null> {
  if (process.platform !== 'linux' && process.platform !== 'darwin') return null;
  const procs = process.platform === 'linux' ? readLinuxProcs() : await readMacProcs();
  if (!procs.find((p) => p.pid === process.pid)?.cwd) return null;
  return usesOf(procs, readRegistry());
}
