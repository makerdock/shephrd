import type { PaneProcessInfo } from './client.ts';
import { foreground } from '../cloud/reattach.ts';

/** What the tab shows (and the prompt routes answer) for a pane whose agent is gone. */
export const AGENT_EXITED = "This tab's agent exited: its terminal is back at the shell prompt. Close the tab, or start the agent again in it.";

/**
 * Whether a pane's agent process is gone: herdr still lists the pane as an agent, but the terminal's foreground is
 * the pane's own shell alone (`cloud/reattach.ts` `foreground`, every signal agreeing). A cloud mirror pane at its
 * shell is a dropped connection, not an exited agent (reattach.ts owns that), so the caller passes `mirror`.
 *
 * The answer is kept `ttlMs` (10 s) per pane, so a dead pane costs one `pane.process_info` per window instead of a
 * screen read per poll, and an agent started again in the pane is seen within one window.
 */
export class ExitedPanes {
  private readonly seen = new Map<string, { exited: boolean; at: number }>();
  private readonly deps: { processInfo(paneId: string): Promise<PaneProcessInfo>; now?: () => number; ttlMs?: number };

  constructor(deps: ExitedPanes['deps']) {
    this.deps = deps;
  }

  async check(paneId: string, mirror = false): Promise<boolean> {
    if (mirror) return false;
    const now = this.deps.now?.() ?? Date.now();
    const hit = this.seen.get(paneId);
    if (hit && now - hit.at < (this.deps.ttlMs ?? 10_000)) return hit.exited;
    // `unknown` (herdr gave nothing to go on) keeps the last answer: never flip a pane to exited on a failed read.
    const info = await this.deps.processInfo(paneId).catch(() => null);
    const fg = foreground(info, '');
    const exited = fg === 'unknown' ? (hit?.exited ?? false) : fg === 'shell';
    this.seen.set(paneId, { exited, at: now });
    return exited;
  }

  /** Forget panes that are no longer in herdr's snapshot. */
  keepOnly(live: Set<string>) {
    for (const id of this.seen.keys()) if (!live.has(id)) this.seen.delete(id);
  }
}
