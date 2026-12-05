import type { HerdrSnapshot } from './types.ts';
import { HARNESS_TOKEN, UNKNOWN_AGENT_KIND, harnessOf } from './model.ts';
import { paneProcessInfo, stampPane, type PaneProcess } from './client.ts';

/**
 * The harness of an agent pane nobody named: Shephrd stamps `shephrd_harness` when it starts an agent (`startAgent`),
 * and herdr names what it detects, but a tab started outside Shephrd can sit as `unknown` (herdr hasn't recognised it
 * yet, or never will). This reads such a pane's foreground processes once and, when one is a known harness CLI, stamps
 * the pane, so `harnessOf` finds it on the next snapshot. Never a guess: no known binary, no stamp.
 */

/** Binary names per harness. A Node CLI shows up as `node …/bin/codex`, so argv entries are matched by basename too. */
const BINARIES: Record<string, string> = {
  claude: 'claude',
  'claude-code': 'claude',
  codex: 'codex',
  opencode: 'opencode',
  devin: 'devin',
  eve: 'eve',
};

const base = (p: string) => p.split('/').pop()?.toLowerCase() ?? '';

/** The harness these foreground processes are running, or null when none is a known harness CLI. */
export function harnessFromProcesses(procs: PaneProcess[]): string | null {
  for (const p of procs) {
    const names = [p.name, p.argv0 ?? '', ...(p.argv ?? []).slice(0, 2)].map(base);
    for (const n of names) {
      const hit = BINARIES[n] ?? BINARIES[n.replace(/\.(m?js|cjs|exe)$/, '')];
      if (hit) return hit;
    }
  }
  return null;
}

/** How long before a pane that showed no known harness is looked at again. */
const RETRY_MS = 30_000;

export interface HarnessDetectorDeps {
  processes: (paneId: string) => Promise<PaneProcess[]>;
  stamp: (paneId: string, tokens: Record<string, string>) => Promise<void>;
}

export class HarnessDetector {
  private tried = new Map<string, number>();
  private inFlight = new Set<string>();

  private readonly deps: HarnessDetectorDeps;
  private readonly now: () => number;

  constructor(deps?: HarnessDetectorDeps, now: () => number = Date.now) {
    this.deps = deps ?? { processes: async (paneId) => (await paneProcessInfo(paneId)).foreground_processes ?? [], stamp: stampPane };
    this.now = now;
  }

  /** Look at every agent pane whose harness is still unknown (at most a few per call). Resolves when they are done. */
  async observe(snap: Pick<HerdrSnapshot, 'agents' | 'panes'>, max = 4): Promise<string[]> {
    const paneById = new Map(snap.panes.map((p) => [p.pane_id, p]));
    const live = new Set(snap.agents.map((a) => a.pane_id));
    for (const id of this.tried.keys()) if (!live.has(id)) this.tried.delete(id);
    const todo = snap.agents
      .filter((a) => harnessOf(a, paneById.get(a.pane_id)) === UNKNOWN_AGENT_KIND)
      .map((a) => a.pane_id)
      .filter((id) => !this.inFlight.has(id) && this.now() - (this.tried.get(id) ?? -Infinity) >= RETRY_MS)
      .slice(0, max);
    const stamped: string[] = [];
    await Promise.all(
      todo.map(async (paneId) => {
        this.inFlight.add(paneId);
        this.tried.set(paneId, this.now());
        try {
          const harness = harnessFromProcesses(await this.deps.processes(paneId));
          if (harness) {
            await this.deps.stamp(paneId, { [HARNESS_TOKEN]: harness });
            stamped.push(paneId);
          }
        } catch {
          // The pane closed or herdr is busy: tried again after RETRY_MS.
        } finally {
          this.inFlight.delete(paneId);
        }
      }),
    );
    return stamped;
  }
}
