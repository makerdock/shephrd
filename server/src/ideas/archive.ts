import type { AgentStatus, Idea, IdeaArchiveReason } from '@shephrd/shared';
import type { Fleet } from '../fleet.ts';
import { closeTab, getSnapshot } from '../herdr/client.ts';
import { closingScratch } from '../scratch/live.ts';
import { IDEA_TOKEN } from '../herdr/model.ts';
import type { HerdrSnapshot } from '../herdr/types.ts';
import { IDEA_JOB_TOKEN } from './agent.ts';
import { IdeaError, type IdeasHome, ideasHome } from './home.ts';
import { markIdeaArchived, markIdeaUnarchived, recordIdeaAgentTurn } from './store.ts';

/**
 * Archiving ideas (docs/API.md "Archiving ideas"), so the Ideas list stays focused. Archived means hidden, never
 * deleted: only a row in Shephrd's store (`idea_archive`, store.ts) changes; the idea's folder and every file in it stay
 * exactly where and as they are.
 *
 * The sweep (on server start, then hourly) archives an idea that
 * - graduated (it became a Workspace: `Idea.graduatedTo`), or
 * - had no activity for 5 days. Its last activity (`Idea.lastActivityAt`, home.ts `withArchive`) is the newest of its
 *   IDEA.md change, a file its checklist items point at, its last agent turn (a transcript write or status change of
 *   its planning agent or a Codex job, remembered after the pane is gone), and for a note idea the note's last edit.
 *   Never its creation time.
 * An unarchived idea (`unarchivedAt`) is left alone for 5 days from then, whichever rule would apply.
 *
 * Archiving stops the idea's agents that are idle (or done), and leaves a working or blocked one running.
 */

export const ARCHIVE_AFTER_MS = 5 * 24 * 60 * 60 * 1000;
export const SWEEP_MS = 60 * 60 * 1000;
/** How often the idea agents' activity is written down, so it outlives their panes. */
const RECORD_MS = 60 * 1000;
/** The first sweep waits for the first herdr snapshot, so live agents' activity counts. */
const FIRST_SWEEP_MS = 30 * 1000;

/** Why the sweep would archive `idea` at `now`, or null to leave it. Pure. */
export function archiveReason(idea: Idea, now: number): IdeaArchiveReason | null {
  if (idea.archived) return null;
  const unarchived = idea.unarchivedAt ? Date.parse(idea.unarchivedAt) : 0;
  if (unarchived && now - unarchived < ARCHIVE_AFTER_MS) return null;
  if (idea.graduatedTo || idea.stage === 'graduated') return 'graduated';
  const last = Math.max(idea.lastActivityAt ? Date.parse(idea.lastActivityAt) : 0, unarchived);
  // Nothing to measure from (no activity on record at all): leave it rather than guess.
  if (!last) return null;
  return now - last >= ARCHIVE_AFTER_MS ? 'stale' : null;
}

/** One of an idea's agents in the hidden Ideas workspace: its planning agent or a Codex job. */
export interface IdeaAgentInfo {
  ideaId: string;
  paneId: string;
  tabId: string;
  status: AgentStatus;
}

/** Every agent in `snap` that belongs to an idea (`shephrd_idea` / `shephrd_idea_job`, on the agent or its pane). */
export function ideaAgentsOf(snap: Pick<HerdrSnapshot, 'panes' | 'agents'>): IdeaAgentInfo[] {
  const tokensOf = new Map(snap.panes.map((p) => [p.pane_id, p.tokens ?? {}]));
  const out: IdeaAgentInfo[] = [];
  for (const a of snap.agents) {
    const t = { ...(tokensOf.get(a.pane_id) ?? {}), ...(a.tokens ?? {}) } as Record<string, string | undefined>;
    const ideaId = t[IDEA_TOKEN] ?? t[IDEA_JOB_TOKEN];
    if (ideaId) out.push({ ideaId, paneId: a.pane_id, tabId: a.tab_id, status: a.agent_status });
  }
  return out;
}

/** Idle enough to stop: it isn't working on something, nor waiting on you. */
const STOPPABLE = new Set<AgentStatus>(['idle', 'done']);

/** The tabs to close for an idea: those whose every agent is idle or done. Busy tabs are left running. Pure. */
export function idleTabs(agents: IdeaAgentInfo[], ideaId: string): { close: string[]; busy: string[] } {
  const byTab = new Map<string, IdeaAgentInfo[]>();
  for (const a of agents) if (a.ideaId === ideaId) byTab.set(a.tabId, [...(byTab.get(a.tabId) ?? []), a]);
  const close: string[] = [];
  const busy: string[] = [];
  for (const [tab, list] of byTab) (list.every((a) => STOPPABLE.has(a.status)) ? close : busy).push(tab);
  return { close, busy };
}

export interface ArchiveDeps {
  home: Pick<IdeasHome, 'list' | 'get' | 'check'>;
  /** The idea agents herdr runs now, with each one's newest activity (ms; 0 when unknown). */
  agents: () => Promise<(IdeaAgentInfo & { lastActivityAt: number })[]>;
  closeTab: (tabId: string) => Promise<void>;
  now: () => number;
}

export interface ArchiveOutcome {
  idea: Idea;
  /** Tabs stopped (idle) and left running (busy). */
  stopped: string[];
  busy: string[];
}

export class IdeaArchiver {
  private deps: ArchiveDeps;
  private timers: NodeJS.Timeout[] = [];
  private sweeping = false;

  constructor(deps: ArchiveDeps) {
    this.deps = deps;
  }

  /** Write down each idea's newest agent activity, so it still counts once the pane is gone. */
  async recordAgentActivity(): Promise<void> {
    const agents = await this.deps.agents();
    for (const a of agents) if (a.lastActivityAt) recordIdeaAgentTurn(a.ideaId, a.lastActivityAt);
  }

  /** What the sweep would archive now, archiving nothing (the dry run). */
  preview(): { idea: Idea; reason: IdeaArchiveReason }[] {
    const now = this.deps.now();
    return this.deps.home.list().flatMap((idea) => {
      const reason = archiveReason(idea, now);
      return reason ? [{ idea, reason }] : [];
    });
  }

  /** Archive every idea the rules pick. Returns what it archived. */
  async sweep(): Promise<ArchiveOutcome[]> {
    if (this.sweeping) return [];
    this.sweeping = true;
    try {
      await this.recordAgentActivity().catch((err) => console.error('[ideas] reading idea agents failed:', (err as Error).message));
      const out: ArchiveOutcome[] = [];
      for (const { idea, reason } of this.preview()) {
        try {
          out.push(await this.archive(idea.id, reason));
        } catch (err) {
          console.error(`[ideas] archiving ${idea.id} failed:`, (err as Error).message);
        }
      }
      if (out.length) console.log(`[ideas] archived ${out.map((o) => `${o.idea.id} (${o.idea.archived?.reason})`).join(', ')}`);
      return out;
    } finally {
      this.sweeping = false;
    }
  }

  /** Archive one idea: mark it, then stop its idle agents (busy ones keep running). Its folder is never touched. */
  async archive(id: string, reason: IdeaArchiveReason = 'manual'): Promise<ArchiveOutcome> {
    if (!this.deps.home.get(id)) throw new IdeaError(404, 'No such idea');
    markIdeaArchived(id, reason, this.deps.now());
    let stopped: string[] = [];
    let busy: string[] = [];
    try {
      const tabs = idleTabs(await this.deps.agents(), id);
      busy = tabs.busy;
      for (const t of tabs.close) {
        try {
          await this.deps.closeTab(t);
          stopped.push(t);
        } catch (err) {
          console.error(`[ideas] stopping ${t} of archived ${id} failed:`, (err as Error).message);
        }
      }
    } catch (err) {
      // herdr down: nothing is running to stop, or nothing we can reach. The idea is archived either way.
      console.error(`[ideas] reading ${id}'s agents failed:`, (err as Error).message);
      stopped = [];
    }
    this.deps.home.check(true);
    return { idea: this.deps.home.get(id)!, stopped, busy };
  }

  /** Bring an idea back; the sweep leaves it alone for 5 days from now. */
  unarchive(id: string): Idea {
    if (!this.deps.home.get(id)) throw new IdeaError(404, 'No such idea');
    markIdeaUnarchived(id, this.deps.now());
    this.deps.home.check(true);
    return this.deps.home.get(id)!;
  }

  /** Sweep shortly after start (once herdr has been read), then hourly; record agent activity every minute. */
  start() {
    if (this.timers.length) return;
    const run = () => void this.sweep().catch((err) => console.error('[ideas] archive sweep failed:', (err as Error).message));
    const first = setTimeout(run, FIRST_SWEEP_MS);
    const hourly = setInterval(run, SWEEP_MS);
    const record = setInterval(() => void this.recordAgentActivity().catch(() => {}), RECORD_MS);
    for (const t of [first, hourly, record]) t.unref();
    this.timers = [first, hourly, record];
  }

  stop() {
    for (const t of this.timers) clearTimeout(t);
    this.timers = [];
  }
}

/** The live deps: herdr's snapshot for the idea agents, Fleet's activity clock for their last turn. */
export function fleetArchiveDeps(fleet: Fleet): ArchiveDeps {
  return {
    home: ideasHome,
    agents: async () => {
      const snap = fleet.snapshot ?? (await getSnapshot());
      const activity = new Map(fleet.ideaAgents.map((a) => [a.paneId, a.lastActivityAt]));
      return ideaAgentsOf(snap).map((a) => ({ ...a, lastActivityAt: activity.get(a.paneId) ?? 0 }));
    },
    closeTab: async (tabId) => {
      const freeScratch = closingScratch(fleet, { tab: tabId });
      await closeTab(tabId);
      freeScratch();
      await fleet.sync().catch(() => {});
    },
    now: Date.now,
  };
}

/** Each idea's newest live agent activity (ms), for `IdeasHome.agentActivity`. */
export function liveIdeaActivity(fleet: Pick<Fleet, 'snapshot' | 'ideaAgents'>): Map<string, number> {
  const out = new Map<string, number>();
  if (!fleet.snapshot) return out;
  const activity = new Map(fleet.ideaAgents.map((a) => [a.paneId, a.lastActivityAt]));
  for (const a of ideaAgentsOf(fleet.snapshot)) {
    const t = activity.get(a.paneId) ?? 0;
    if (t > (out.get(a.ideaId) ?? 0)) out.set(a.ideaId, t);
  }
  return out;
}
