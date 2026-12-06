import type { Workspace } from '@shephrd/shared';
import type { PrMergedListener } from '../workspace-agent/attention.ts';
import { DAILY_MS, rescanIfNeeded, type DetectTrigger } from './detect.ts';
import { getSettings } from './store.ts';

/**
 * The detector's triggers and the merge feed (T14), kept to a few hooks:
 * - Workspace added, a manifest mtime change and the daily pass all come from `onTick` (the scanner's 60 s tick, unless
 *   the mode is `off`): at most every `POLL_MS` per Workspace it asks `rescanIfNeeded`, which rescans a Workspace it has
 *   never scanned (a newly added one, or after a restart), one whose manifests changed, or one a day has passed on.
 * - A merge into the Workspace's default branch rescans at once (`rescanIfNeeded(…, 'merge')`) and records a `merge`
 *   deploy event, whose +5/+15/+60 min windows the scanner runs (deploys.ts).
 *
 * Merges come from `onPrMerged` (attention.ts): a PR the server reads as merged. Only PRs a card or Session tracks are
 * read, so a PR merged on GitHub with no card is not seen: there is no complete merge feed. Vercel deploys cover those.
 */

export const POLL_MS = 5 * 60_000;

export interface TriggerDeps {
  workspaces(): readonly Pick<Workspace, 'id' | 'root'>[];
  /** A Workspace was rescanned: raise the connect cards for what it found (`Connector.raiseCards`). */
  rescanned?: (workspaceId: string) => unknown;
  rescan?: typeof rescanIfNeeded;
}

export class DetectTriggers {
  private readonly d: TriggerDeps;
  private readonly polled = new Map<string, number>();
  private readonly lastDaily = new Map<string, number>();

  constructor(deps: TriggerDeps) {
    this.d = deps;
  }

  private run(ws: Pick<Workspace, 'id' | 'root'>, trigger: DetectTrigger, now: number) {
    if (!ws.root) return;
    try {
      const r = (this.d.rescan ?? rescanIfNeeded)(ws.id, ws.root, trigger, { now });
      if (r.rescanned) void Promise.resolve(this.d.rescanned?.(ws.id)).catch((err) => console.error('[prodwatch] connect cards failed:', (err as Error).message));
    } catch (err) {
      console.error('[prodwatch] detect failed:', (err as Error).message);
    }
  }

  /** The scanner's tick: poll every Workspace, at most once per `POLL_MS` each; the first poll of a day is the `daily` one. */
  onTick(now: number) {
    for (const ws of this.d.workspaces()) {
      if (now - (this.polled.get(ws.id) ?? -Infinity) < POLL_MS) continue;
      this.polled.set(ws.id, now);
      const daily = now - (this.lastDaily.get(ws.id) ?? -Infinity) >= DAILY_MS;
      if (daily) this.lastDaily.set(ws.id, now);
      this.run(ws, daily ? 'daily' : 'poll', now);
    }
  }

  /** A merge into a Workspace's default branch. */
  onMerge(workspaceId: string, now: number) {
    if (getSettings().mode === 'off') return;
    const ws = this.d.workspaces().find((w) => w.id === workspaceId);
    if (ws) this.run(ws, 'merge', now);
  }
}

export interface MergeWatchDeps {
  workspaces(): readonly Pick<Workspace, 'id' | 'root'>[];
  /** The `owner/repo`s (lower-case) a Workspace's checkout belongs to. */
  repos(root: string): Promise<ReadonlySet<string>>;
  defaultBranch(root: string): Promise<string>;
  /** Records the merge (`ProdWatchScanner.recordMerge`) and fires the detector's merge trigger. */
  merged(workspaceId: string, ev: { ref: string; sha: string | null; at: number }): void;
}

/** The `onPrMerged` listener: a merged PR whose base is the default branch of the Workspace that owns its repo. */
export function mergeListener(d: MergeWatchDeps): PrMergedListener {
  const seen = new Set<string>();
  return (pr, m) => {
    const ref = m.sha ?? pr.url;
    const repo = pr.repo?.toLowerCase();
    if (!repo || !pr.base || seen.has(ref)) return;
    seen.add(ref);
    void (async () => {
      for (const ws of d.workspaces()) {
        if (!ws.root || !(await d.repos(ws.root)).has(repo) || pr.base !== (await d.defaultBranch(ws.root))) continue;
        d.merged(ws.id, { ref, sha: m.sha, at: m.at });
      }
    })().catch((err) => console.error('[prodwatch] merge event failed:', (err as Error).message));
  };
}
