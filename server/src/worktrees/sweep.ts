import { execFile } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { promisify } from 'node:util';
import { parseDu } from '../system/disk.ts';
import { type LinkedWorktree, type TreeChanges, git, irreplaceableIgnored, isUnder, lastTouched, linkedWorktree, listWorktrees, real, treeChanges, unpushedCommits } from './git.ts';
import { recover, retire, withWorktrees, worktreesRoot } from './retire.ts';

/**
 * The worktree sweep: on start and hourly, remove the Session worktrees whose work is over, whatever left them behind
 * (a removal that failed, a tab closed in herdr, a crash). It deletes unattended, so it removes one only when all hold:
 *
 * - nobody is in it: no herdr pane, no process working in it or run from it. Not knowing (herdr or the process list
 *   unreadable) skips the whole sweep;
 * - its work is over: its Session was closed in Shephrd and not reopened, or a merged PR's head is exactly its commit.
 *   Never "its commits are on main": a branch cut a minute ago is too;
 * - nothing is lost: no uncommitted edits, every commit on a remote or (a merged PR's) kept by its local branch, no
 *   ignored file that can't be made again, not locked, no submodules, untouched for `QUIET_MS`.
 *
 * Files missing from disk and nothing else is a removal cut off halfway, when its Session was closed as a worktree
 * (closing needs a clean tree): the sweep finishes it. Everything else is left alone and listed on one "Needs you" card
 * per repo (`keptFor`, attention.ts). `SHEPHRD_WORKTREE_SWEEP=0` turns it off.
 */

const run = promisify(execFile);
export const SWEEP_MS = 60 * 60_000;
/** The first sweep waits for herdr's first snapshot and for startup to settle. */
const FIRST_SWEEP_MS = 90_000;
/** Left alone this long after the last sign of work. */
export const QUIET_MS = 24 * 60 * 60_000;
const SIZE_TTL_MS = 24 * 60 * 60_000;
const PATH = `${process.env.PATH ?? ''}:/opt/homebrew/bin:/usr/local/bin`;

export interface WorktreeFacts {
  live: boolean;
  quiet: boolean;
  locked: string | null;
  submodules: boolean;
  changes: TreeChanges;
  unpushed: number;
  branch: string | null;
  /** Its newest closed record, not reopened; `asWorktree` when closing knew it was a worktree (so it was clean). */
  closed: { asWorktree: boolean } | null;
  /** The merged PR whose head is this commit. */
  mergedPr: number | null;
  ignored: string[];
}

/** `remove`, `busy` (leave it, say nothing), or `keep` with why (it goes on the card). Pure. */
export type Verdict = { do: 'remove' } | { do: 'busy' } | { do: 'keep'; why: string };

const n = (count: number, what: string) => `${count} ${what}${count === 1 ? '' : 's'}`;

export function decide(f: WorktreeFacts): Verdict {
  if (f.live || !f.quiet) return { do: 'busy' };
  const keep = (why: string): Verdict => ({ do: 'keep', why });
  if (f.locked !== null) return keep(f.locked ? `locked: ${f.locked}` : 'locked');
  if (f.submodules) return keep('has git submodules');
  if (f.changes.edits) return keep(n(f.changes.edits, 'uncommitted file'));
  if (f.changes.missing && !f.closed?.asWorktree) return keep(`${n(f.changes.missing, 'file')} deleted but not committed`);
  // A branch outlives its worktree, so a merged PR's commits stay on it; a detached HEAD's would not.
  if (f.unpushed && !(f.mergedPr && f.branch)) return keep(n(f.unpushed, 'unpushed commit'));
  if (f.ignored.length) return keep(`files git ignores: ${f.ignored.join(', ')}`);
  if (!f.closed && !f.mergedPr) return keep('clean and pushed, but no closed Session or merged PR says it is finished');
  return { do: 'remove' };
}

export interface KeptWorktree {
  path: string;
  name: string;
  /** The repo's main checkout; null when it isn't a readable worktree. */
  main: string | null;
  why: string;
  bytes: number;
}

export interface SweepDeps {
  /** Every herdr pane's folder, or null when herdr can't be read. */
  paneCwds: () => Promise<string[] | null>;
  /** Every process's working folder and command line, or null when unreadable. */
  processes: () => Promise<string[] | null>;
  closed: (dir: string) => { asWorktree: boolean } | null;
  mergedPr: (w: LinkedWorktree) => Promise<number | null>;
  /** Main checkouts of the open Workspaces. */
  roots: () => string[];
  size: (dirs: string[]) => Promise<Map<string, number>>;
  now: () => number;
}

export class WorktreeSweep {
  private deps: SweepDeps;
  private kept: KeptWorktree[] = [];
  private sizes = new Map<string, { at: number; bytes: number }>();
  private since = new Map<string, number>();
  private running = false;

  constructor(deps: SweepDeps) {
    this.deps = deps;
  }

  start() {
    if (process.env.SHEPHRD_WORKTREE_SWEEP === '0') return;
    const go = () => void this.sweep().catch((err) => console.error('[worktrees] sweep failed:', (err as Error).message));
    setTimeout(go, FIRST_SWEEP_MS).unref();
    setInterval(go, SWEEP_MS).unref();
  }

  /** The worktrees of the repo at `root` the last sweep left for you, biggest first. */
  keptFor(root: string | null): KeptWorktree[] {
    if (!root) return [];
    const r = real(root);
    return this.kept.filter((k) => k.main && real(k.main) === r && fs.existsSync(k.path)).sort((a, b) => b.bytes - a.bytes);
  }

  /** When the newest of these was first left (ms): a card's time, so it doesn't move with every sweep. */
  keptAt(kept: KeptWorktree[]): number {
    return Math.max(0, ...kept.map((k) => this.since.get(k.path) ?? 0)) || this.deps.now();
  }

  /** Removes what `decide` allows; with `dryRun`, changes nothing and returns what it would remove. */
  async sweep(opts: { dryRun?: boolean } = {}): Promise<{ removed: string[]; kept: KeptWorktree[]; skipped: boolean }> {
    if (this.running) return { removed: [], kept: this.kept, skipped: true };
    this.running = true;
    try {
      const root = worktreesRoot();
      if (!opts.dryRun) await withWorktrees(() => recover(this.deps.roots()));
      const users = await this.users();
      if (!users) return { removed: [], kept: this.kept, skipped: true };
      const removed: string[] = [];
      const kept: KeptWorktree[] = [];
      for (const dir of candidates(root)) {
        const name = path.relative(root, dir);
        const w = await linkedWorktree(dir);
        if (!w || real(w.top) !== dir) {
          if (!inUse(dir, users)) kept.push({ path: dir, name, main: w?.main ?? repoByName(this.deps.roots(), name), why: 'not a readable git worktree', bytes: 0 });
          continue;
        }
        try {
          let verdict = decide(await this.facts(w, users));
          if (verdict.do === 'remove' && !opts.dryRun) {
            const why = await this.remove(w);
            if (why) verdict = why === 'busy' ? { do: 'busy' } : { do: 'keep', why };
          }
          if (verdict.do === 'remove') removed.push(dir);
          else if (verdict.do === 'keep') kept.push({ path: dir, name, main: w.main, why: verdict.why, bytes: 0 });
        } catch (err) {
          kept.push({ path: dir, name, main: w.main, why: `couldn't be checked: ${(err as Error).message.split('\n')[0]}`, bytes: 0 });
        }
      }
      await this.measure(kept);
      this.since = new Map(kept.map((k) => [k.path, this.since.get(k.path) ?? this.deps.now()]));
      this.kept = kept;
      if (removed.length && !opts.dryRun) console.log(`[worktrees] removed ${removed.length}: ${removed.map((d) => path.relative(root, d)).join(', ')}`);
      return { removed, kept, skipped: false };
    } finally {
      this.running = false;
    }
  }

  /** Who is working where, fresh, or null when either half can't be read. */
  private async users(): Promise<string[] | null> {
    const [panes, procs] = await Promise.all([this.deps.paneCwds().catch(() => null), this.deps.processes().catch(() => null)]);
    return panes && procs?.length ? [...panes.map(real), ...procs] : null;
  }

  private async facts(w: LinkedWorktree, users: string[]): Promise<WorktreeFacts> {
    const base = {
      live: inUse(w.top, users),
      quiet: this.deps.now() - lastTouched(w.top, w.gitDir) >= QUIET_MS,
      locked: (await listWorktrees(w.main)).find((x) => real(x.path) === real(w.top))?.locked ?? null,
      submodules: fs.existsSync(path.join(w.gitDir, 'modules')),
      branch: w.branch,
      closed: this.deps.closed(w.top),
    };
    // Busy ones end here: no git status or GitHub call for a worktree someone is in.
    if (base.live || !base.quiet) return { ...base, changes: { edits: 0, missing: 0 }, unpushed: 0, mergedPr: null, ignored: [] };
    const changes = await treeChanges(w.top);
    const unpushed = await unpushedCommits(w.top);
    const mergedPr = w.branch && (unpushed || !base.closed) && !changes.edits ? await this.deps.mergedPr(w).catch(() => null) : null;
    return { ...base, changes, unpushed, mergedPr, ignored: await irreplaceableIgnored(w.top, w.main) };
  }

  /** Null when removed, `busy`, or why it stays: everything is looked at again right before, and once it has moved. */
  private remove(w: LinkedWorktree): Promise<string | null> {
    return withWorktrees(async () => {
      const users = await this.users();
      if (!users) return 'busy';
      const facts = await this.facts(w, users);
      const verdict = decide(facts);
      if (verdict.do !== 'remove') return verdict.do === 'busy' ? 'busy' : verdict.why;
      return retire(w.top, w.main, async (at) => {
        const changes = await treeChanges(at);
        const head = (await git(at, ['rev-parse', 'HEAD'])).trim();
        if (head !== w.head) return 'busy';
        return changes.edits !== facts.changes.edits || changes.missing !== facts.changes.missing ? 'busy' : null;
      });
    });
  }

  private async measure(kept: KeptWorktree[]) {
    const now = this.deps.now();
    const stale = kept.filter((k) => now - (this.sizes.get(k.path)?.at ?? -Infinity) > SIZE_TTL_MS).map((k) => k.path);
    if (stale.length) for (const [p, bytes] of await this.deps.size(stale).catch(() => new Map<string, number>())) this.sizes.set(p, { at: now, bytes });
    for (const k of kept) k.bytes = this.sizes.get(k.path)?.bytes ?? 0;
  }
}

/** `<root>/<repo>/<branch>` folders, real ones only (no symlinks, no dot folders). */
function candidates(root: string): string[] {
  const dirs = (d: string) => {
    try {
      return fs.readdirSync(d, { withFileTypes: true }).filter((e) => e.isDirectory() && !e.name.startsWith('.')).map((e) => path.join(d, e.name));
    } catch {
      return [];
    }
  };
  return dirs(root).flatMap(dirs);
}

const repoByName = (roots: string[], name: string) => roots.find((r) => path.basename(r) === name.split(path.sep)[0]) ?? null;

/** Whether anything in `users` (folders and command lines) is in `dir` or names a path in it. */
export function inUse(dir: string, users: string[]): boolean {
  return users.some((u) => {
    for (let i = u.indexOf(dir); i !== -1; i = u.indexOf(dir, i + 1)) {
      const next = u[i + dir.length];
      if (next === undefined || !/[A-Za-z0-9_.-]/.test(next)) return true;
    }
    return false;
  });
}

/** The card for a Workspace's kept worktrees: its short line and the list. Null when there are none. */
export function keptCard(kept: KeptWorktree[]): { title: string; headline: string; summary: string } | null {
  if (!kept.length) return null;
  const gb = (b: number) => (b >= 1e9 ? `${(b / 1e9).toFixed(1)} GB` : b >= 1e6 ? `${Math.round(b / 1e6)} MB` : '');
  const total = gb(kept.reduce((s, k) => s + k.bytes, 0));
  const title = `${n(kept.length, 'leftover worktree')}${total ? `, ${total}` : ''}`;
  return {
    title,
    headline: `${kept.length === 1 ? 'One old worktree needs' : `${kept.length} old worktrees need`} a look: Shephrd won't delete work it isn't sure is safe.`,
    // Starts with what changes (attention.ts fingerprints a card's first words): a new leftover shows a dismissed card again.
    summary: `${title}.\n${kept.map((k) => `- ${path.basename(k.path)}${gb(k.bytes) ? ` (${gb(k.bytes)})` : ''}: ${k.why}`).join('\n')}\n\nThey are in ${path.dirname(kept[0]!.path)}.`,
  };
}

// ---- The live readers ------------------------------------------------------------------------

/** Working folders (`lsof`, or /proc on Linux) and command lines (`ps`) of every process of this user. */
export async function readProcesses(): Promise<string[] | null> {
  const ps = (await run('ps', ['-axww', '-o', 'command='], { timeout: 15_000, maxBuffer: 32 * 1024 * 1024 })).stdout.split('\n').filter(Boolean);
  let cwds: string[] = [];
  if (process.platform === 'linux') {
    for (const pid of fs.readdirSync('/proc').filter((p) => /^\d+$/.test(p))) {
      try {
        cwds.push(fs.readlinkSync(`/proc/${pid}/cwd`));
      } catch {
        // Gone, or another user's.
      }
    }
  } else {
    // lsof exits 1 when it couldn't read some process and still prints the rest.
    const out = await run('/usr/sbin/lsof', ['-a', '-u', String(process.getuid!()), '-d', 'cwd', '-Fn'], { timeout: 60_000, maxBuffer: 32 * 1024 * 1024 }).then(
      (r) => r.stdout,
      (err: { stdout?: string; killed?: boolean }) => (err.killed ? '' : (err.stdout ?? '')),
    );
    cwds = out.split('\n').filter((l) => l.startsWith('n')).map((l) => l.slice(1));
  }
  // At least this server's own folder: an empty list means the reader failed, not that nobody is working.
  return cwds.length && ps.length ? [...cwds, ...ps] : null;
}

/** The merged PR whose head is exactly this worktree's commit. */
export async function readMergedPr(w: LinkedWorktree): Promise<number | null> {
  const { stdout } = await run('gh', ['pr', 'list', '--head', w.branch!, '--state', 'merged', '--json', 'number,headRefOid'], { cwd: w.main, timeout: 20_000, env: { ...process.env, PATH, GH_PROMPT_DISABLED: '1' } });
  const list = JSON.parse(stdout) as { number: number; headRefOid: string }[];
  return list.find((p) => p.headRefOid === w.head)?.number ?? null;
}

export async function readSizes(dirs: string[]): Promise<Map<string, number>> {
  const out = await run('nice', ['-n', '20', 'du', '-sk', ...dirs], { timeout: 5 * 60_000, maxBuffer: 4 * 1024 * 1024 }).then(
    (r) => r.stdout,
    (err: { stdout?: string }) => err.stdout ?? '',
  );
  return parseDu(out);
}

