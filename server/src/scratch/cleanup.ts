import path from 'node:path';
import { type ScratchFolder, SESSION_ID, allFolders, claudeRoots, foldersOf, measure, removeFolder, sameSlug, shortName, stagingFolders, unfinished } from './folders.ts';
import type { ScratchUses } from './uses.ts';
import { inUse } from '../worktrees/sweep.ts';

/**
 * Deleting the temporary files of ended Claude Code sessions (docs/API.md "Scratch folders"). Two ways in:
 *
 * - `release(ids)`: Shephrd closed these sessions. Waits for their processes to end, then deletes their folders. It runs
 *   beside the close and never rejects, so it can neither hold a close up nor fail it. What is still in use after
 *   `WAITS_MS` stays for the sweep.
 * - `sweep()`: the backstop for agents that died or were closed outside Shephrd: every folder of the exact layouts whose
 *   session isn't running, that no process is in, untouched for `QUIET_MS`.
 *
 * Both ask who is using what right before deleting (`uses.ts`, herdr), and not knowing means nothing is deleted. A chat
 * keeps its pictures: each session's transcript is read once more for images not copied to the data dir yet, first.
 * `SHEPHRD_SCRATCH_CLEANUP=0` turns it all off.
 */

export const QUIET_MS = 24 * 60 * 60_000;
/** Between looks at whether a closed agent has ended: about a minute in all. */
const WAITS_MS = [1_000, 2_000, 4_000, 8_000, 15_000, 30_000];

export interface ScratchDeps {
  uid: number;
  /** Folders that may hold a `claude-<uid>` root. */
  bases: () => (string | undefined)[];
  /** The temp dir Shephrd stages its own files in. */
  staging: () => string;
  uses: () => Promise<ScratchUses | null>;
  /** Session ids of every agent herdr has open, and those an open tab went on from in another harness. Null: unknown. */
  open: () => Promise<string[] | null>;
  /** Every session with a transcript, and the project folder names it is under. */
  transcripts: () => Map<string, string[]>;
  /** Copy the images a session's transcript names into the data dir. */
  keepImages: (sessionId: string) => Promise<void>;
  now: () => number;
  wait: (ms: number) => Promise<void>;
  log: (line: string) => void;
}

export interface Removed {
  folders: string[];
  bytes: number;
}

interface Live {
  uses: ScratchUses;
  sessions: Set<string>;
  shorts: Set<string>;
}

/** How old an answer about who is running may be when a folder is deleted: one look can take seconds (lsof). */
const FRESH_MS = 5_000;

const size = (b: number) => (b >= 1e9 ? `${(b / 1e9).toFixed(1)} GB` : b >= 1e6 ? `${Math.round(b / 1e6)} MB` : `${Math.round(b / 1e3)} KB`);

export class ScratchCleanup {
  deps: ScratchDeps;
  private sweeping = false;

  constructor(deps: ScratchDeps) {
    this.deps = deps;
  }

  private get off() {
    return process.env.SHEPHRD_SCRATCH_CLEANUP === '0';
  }

  /** Shephrd closed these sessions. Resolves when done; never rejects. */
  async release(sessionIds: string[]): Promise<Removed> {
    const removed: Removed = { folders: [], bytes: 0 };
    const ids = [...new Set(sessionIds)].filter((id) => SESSION_ID.test(id));
    if (this.off || !ids.length) return removed;
    try {
      const stuck = new Set<string>();
      const left = () => foldersOf(claudeRoots(this.deps.bases(), this.deps.uid), ids.filter((id) => !stuck.has(id)), this.deps.uid);
      for (let i = 0; left().length; i++) {
        const live = await this.live();
        const free = live ? left().filter((f) => !this.busy(f, live)) : [];
        if (free.length) for (const id of await this.remove(free, removed, null)) stuck.add(id);
        if (i === WAITS_MS.length || !left().length) break;
        await this.deps.wait(WAITS_MS[i]!);
      }
    } catch (err) {
      console.error('[scratch] cleaning up after a close failed:', (err as Error).message);
    }
    this.report(removed, 'of closed Sessions');
    return removed;
  }

  async sweep(): Promise<Removed> {
    const removed: Removed = { folders: [], bytes: 0 };
    if (this.off || this.sweeping) return removed;
    this.sweeping = true;
    try {
      const { uid } = this.deps;
      const roots = claudeRoots(this.deps.bases(), uid);
      const shorts = new Map([...this.deps.transcripts().keys()].map((id) => [shortName(id), id]));
      const cutoff = this.deps.now() - QUIET_MS;
      const quiet: ScratchFolder[] = [];
      for (const f of allFolders(roots, uid, (s) => shorts.get(s) ?? null)) if (await this.quiet(f.path, cutoff)) quiet.push(f);
      const staging: string[] = [];
      for (const p of stagingFolders(this.deps.staging(), uid)) if (await this.quiet(p, cutoff)) staging.push(p);
      // Asked after the walk, which can take a while: the answer has to be fresh.
      const live = quiet.length || staging.length ? await this.live() : null;
      if (live) {
        await this.remove(quiet.filter((f) => !this.busy(f, live)), removed, cutoff);
        const fresh = this.fresh();
        for (const p of staging) await this.one(path.dirname(p), p, removed, cutoff, async () => {
          const now = await fresh();
          return !!now && !inUse(p, now.uses.paths);
        });
      }
      for (const root of roots) for (const p of unfinished([root], uid)) await this.one(root, p, removed, null);
    } catch (err) {
      console.error('[scratch] sweep failed:', (err as Error).message);
    } finally {
      this.sweeping = false;
    }
    this.report(removed, 'nobody uses');
    return removed;
  }

  private report(r: Removed, what: string) {
    if (r.folders.length) this.deps.log(`[scratch] removed ${r.folders.length} temp folder${r.folders.length === 1 ? '' : 's'} ${what}, ${size(r.bytes)} freed`);
  }

  private async quiet(p: string, cutoff: number): Promise<boolean> {
    const t = await measure(p).catch(() => null);
    return !!t && !t.mounted && t.touched < cutoff;
  }

  /** Who is running, fresh. Null when any part can't be read. */
  private async live(): Promise<Live | null> {
    const [uses, open] = await Promise.all([this.deps.uses().catch(() => null), this.deps.open().catch(() => null)]);
    if (!uses || !open) return null;
    const sessions = new Set([...uses.sessions, ...open]);
    return { uses, sessions, shorts: new Set([...sessions].map(shortName)) };
  }

  /** `live`, asked again once the last answer is `FRESH_MS` old. */
  private fresh(): () => Promise<Live | null> {
    let last: { at: number; live: Live | null } | null = null;
    return async () => {
      if (!last || this.deps.now() - last.at >= FRESH_MS) {
        const live = await this.live();
        last = { at: this.deps.now(), live };
      }
      return last.live;
    };
  }

  private busy(f: ScratchFolder, live: Live): boolean {
    // macOS: a command line says /tmp where the real path is /private/tmp.
    if (live.shorts.has(f.short) || [f.path, f.path.replace(/^\/private\//, '/')].some((p) => inUse(p, live.uses.paths))) return true;
    if (!live.uses.unknownCwds.length) return false;
    // A Claude Code whose session we can't name: it may be any session of its working folder.
    const slugs = f.slug !== null ? [f.slug] : f.sessionId ? (this.deps.transcripts().get(f.sessionId) ?? []) : [];
    return !slugs.length || live.uses.unknownCwds.some((cwd) => cwd === null || slugs.some((s) => sameSlug(s, cwd)));
  }

  /** Answers the sessions whose images couldn't be copied: their folders stay. */
  private async remove(folders: ScratchFolder[], removed: Removed, cutoff: number | null): Promise<Set<string>> {
    const stuck = new Set<string>();
    for (const id of new Set(folders.flatMap((f) => f.sessionId ?? []))) {
      await this.deps.keepImages(id).catch((err: Error) => {
        stuck.add(id);
        console.error(`[scratch] ${id}: its images couldn't be copied, so its folders stay:`, err.message);
      });
    }
    // Reading transcripts and deleting big folders take time, and a Session can be reopened meanwhile: asked again right
    // before each delete.
    const fresh = this.fresh();
    for (const f of folders) {
      if (stuck.has(f.sessionId ?? '')) continue;
      await this.one(f.root, f.path, removed, cutoff, async () => {
        const live = await fresh();
        return !!live && !this.busy(f, live);
      });
    }
    return stuck;
  }

  /** One folder; a failure is logged and the next one goes on. `cutoff`: only if still untouched since. `free`: the last look. */
  private async one(root: string, p: string, removed: Removed, cutoff: number | null, free?: () => Promise<boolean>) {
    try {
      const t = await measure(p);
      if (t.mounted || (cutoff !== null && t.touched >= cutoff)) return;
      if (free && !(await free())) return;
      if (!(await removeFolder(root, p, this.deps.uid))) return;
      removed.folders.push(p);
      removed.bytes += t.bytes;
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code !== 'ENOENT') console.error(`[scratch] ${p}:`, (err as Error).message);
    }
  }
}
