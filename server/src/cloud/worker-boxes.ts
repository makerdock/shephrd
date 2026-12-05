/**
 * A cloud Worker's box, from its pane going away to its deletion. `lifecycle.ts` makes and closes a box; this decides
 * *when* a Worker's box is let go, because nothing closed it before: a Worker's pane closing (or it finishing) left its
 * `shephrd-wk-*` box running against the cloud cap.
 *
 * - `WorkerBoxRegistry`: which box belongs to which Worker pane (and its repo and branch), kept in `<dataDir>/cloud`
 *   so a restart still knows. The herdr pane is gone by the time `worker-gone` fires, so its stamps can't say.
 * - `release`: delete the box, but only once its work is pushed (`CloudBoxes.close`: no uncommitted or unpushed work,
 *   regenerated `docs/reports/cloud-parity.*` ignored). Otherwise the box is kept and a card names the branch.
 * - `onWorkerGone`: a Worker's pane closed → `release`.
 * - `sweep`: any worker box with no mirror pane left, older than the grace period → `release`, logged.
 */
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import type { CloseBoxOutcome } from './lifecycle.ts';
import { ROLE_META } from './lifecycle.ts';
import type { Box } from './provider.ts';

export interface WorkerBoxEntry {
  paneId: string;
  boxId: string;
  parentPaneId: string;
  workspaceId: string;
  repo: string;
  branch: string;
  startedAt: number;
}

export class WorkerBoxRegistry {
  private readonly file: string | null;
  private entries: WorkerBoxEntry[] = [];

  /** `file` null keeps it in memory (tests). */
  constructor(file: string | null) {
    this.file = file;
    if (file) {
      try {
        const j = JSON.parse(readFileSync(file, 'utf8')) as unknown;
        if (Array.isArray(j)) this.entries = j.filter((e): e is WorkerBoxEntry => !!e && typeof e.boxId === 'string' && typeof e.paneId === 'string');
      } catch {
        // none yet, or unreadable: start empty; the sweep still finds orphans from the provider's own list
      }
    }
  }

  add(e: WorkerBoxEntry) {
    this.entries = [...this.entries.filter((x) => x.boxId !== e.boxId), e];
    this.save();
  }
  byPane(paneId: string) {
    return this.entries.find((e) => e.paneId === paneId);
  }
  byBox(boxId: string) {
    return this.entries.find((e) => e.boxId === boxId);
  }
  remove(boxId: string) {
    if (!this.byBox(boxId)) return;
    this.entries = this.entries.filter((e) => e.boxId !== boxId);
    this.save();
  }
  all() {
    return [...this.entries];
  }
  private save() {
    if (!this.file) return;
    try {
      mkdirSync(path.dirname(this.file), { recursive: true });
      writeFileSync(this.file, JSON.stringify(this.entries));
    } catch (err) {
      console.error('[cloud] saving the worker box registry:', (err as Error).message);
    }
  }
}

export const WORKER_BOX_PREFIX = 'shephrd-wk-';
export const isWorkerBox = (b: Pick<Box, 'name' | 'meta'>) => b.meta[ROLE_META] === 'worker' || b.name.startsWith(WORKER_BOX_PREFIX);

/** How long an orphaned worker box is left alone before the sweep looks at it (a box still being set up has no tab yet). */
export const DEFAULT_GRACE_MS = 30 * 60_000;

export type ReleaseOutcome = { released: true; deleted: boolean } | { released: false; reason: string; branch: string | null };

export interface KeptBox {
  boxId: string;
  branch: string | null;
  reason: string;
  since: number;
}

export interface WorkerBoxDeps {
  registry: WorkerBoxRegistry;
  boxes: { alive(): Promise<Box[]>; close(boxId: string, repo: string | undefined, opts: { discard: boolean }): Promise<CloseBoxOutcome> };
  /** The bridge stops polling a box that is gone. */
  untrack(boxId: string): void;
  /** Box ids that still have a mirror pane in herdr; null when herdr can't be read (nothing is swept then). */
  livePanes(): Set<string> | null;
  now?(): number;
  graceMs?: number;
  log?(line: string): void;
}

export class WorkerBoxes {
  readonly registry: WorkerBoxRegistry;
  private readonly deps: WorkerBoxDeps;
  /** Boxes kept because their work isn't pushed, by box id. */
  private readonly kept = new Map<string, KeptBox>();
  private readonly firstSeen = new Map<string, number>();
  private readonly busy = new Set<string>();

  constructor(deps: WorkerBoxDeps) {
    this.deps = deps;
    this.registry = deps.registry;
  }

  private now() {
    return (this.deps.now ?? Date.now)();
  }
  private log(line: string) {
    (this.deps.log ?? ((l) => console.error(l)))(line);
  }

  /** Delete a Worker's box if its work is pushed (or `discard`); else keep it and remember why. */
  async release(boxId: string, opts: { discard: boolean }): Promise<ReleaseOutcome> {
    const entry = this.registry.byBox(boxId);
    const out = await this.deps.boxes.close(boxId, entry?.repo, opts);
    if (!out.closed) {
      const branch = out.branch ?? entry?.branch ?? null;
      const prev = this.kept.get(boxId);
      this.kept.set(boxId, { boxId, branch, reason: out.reason, since: prev?.since ?? this.now() });
      return { released: false, reason: out.reason, branch };
    }
    this.kept.delete(boxId);
    this.firstSeen.delete(boxId);
    this.registry.remove(boxId);
    this.deps.untrack(boxId);
    if (out.deleted) this.log(`[cloud] deleted worker box ${boxId}${entry ? ` (${entry.branch}, pane ${entry.paneId})` : ''}${opts.discard ? ' with discard' : ': its work is pushed'}`);
    return { released: true, deleted: out.deleted };
  }

  /** A Worker's pane closed or it was reported gone. A Worker with no registered box (a local one) is not ours. */
  async onWorkerGone(paneId: string): Promise<ReleaseOutcome | null> {
    const entry = this.registry.byPane(paneId);
    if (!entry) return null;
    return this.guarded(entry.boxId, () => this.release(entry.boxId, { discard: false }));
  }

  private async guarded<T>(boxId: string, fn: () => Promise<T>): Promise<T | null> {
    if (this.busy.has(boxId)) return null;
    this.busy.add(boxId);
    try {
      return await fn();
    } finally {
      this.busy.delete(boxId);
    }
  }

  /** Delete worker boxes whose Worker is gone, after the grace period and the pushed-work check. Returns the deleted ids. */
  async sweep(): Promise<string[]> {
    const live = this.deps.livePanes();
    if (!live) return [];
    const workerBoxes = (await this.deps.boxes.alive()).filter(isWorkerBox);
    const ids = new Set(workerBoxes.map((b) => b.id));
    for (const e of this.registry.all()) if (!ids.has(e.boxId)) this.registry.remove(e.boxId);
    for (const id of [...this.kept.keys()]) if (!ids.has(id)) this.kept.delete(id);
    for (const id of [...this.firstSeen.keys()]) if (!ids.has(id)) this.firstSeen.delete(id);
    const deleted: string[] = [];
    const grace = this.deps.graceMs ?? DEFAULT_GRACE_MS;
    for (const b of workerBoxes) {
      if (live.has(b.id)) continue;
      const seen = this.firstSeen.get(b.id) ?? this.now();
      this.firstSeen.set(b.id, seen);
      const since = b.createdAt ?? this.registry.byBox(b.id)?.startedAt ?? seen;
      if (this.now() - since < grace) continue;
      const out = await this.guarded(b.id, () => this.release(b.id, { discard: false }));
      if (out?.released && out.deleted) deleted.push(b.id);
      else if (out && !out.released) this.log(`[cloud] kept orphaned worker box ${b.id}: ${out.reason}`);
    }
    return deleted;
  }

  /** The "Needs you" cards for boxes kept because they hold unpushed work (shown with the load guard's cards). */
  cards() {
    return [...this.kept.values()].map((k) => ({
      id: `system:worker-box:${k.boxId}`,
      title: k.branch ? `Worker box kept: unpushed work on ${k.branch}` : 'Worker box kept: unpushed work',
      summary: `A Worker's pane is gone, but its box ${k.boxId} was kept: ${k.reason.replace(/\.?\s*Have it commit.*$/, '')}. It still counts toward the cloud cap. Once the work is pushed Shephrd deletes the box by itself; to drop it now, run \`instabox rm ${k.boxId}\`.`,
      headline: `${k.branch ?? k.boxId}: a closed Worker's box still holds unpushed work.`,
      fingerprint: `${k.boxId}:${k.branch ?? ''}`,
    }));
  }
}
