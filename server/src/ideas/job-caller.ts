import path from 'node:path';
import type { HerdrSnapshot } from '../herdr/types.ts';
import { IDEA_TOKEN } from '../herdr/model.ts';
import { IDEA_JOB_TOKEN, isIdeaPane } from './agent.ts';
import { ideasHome } from './home.ts';
import type { IdeaPipeline } from './pipeline.ts';

/**
 * A report from a pane Shephrd started for an idea (a Codex job or the planning agent). Such a pane belongs to no
 * Orchestrator, so `resolveCaller` (hierarchy/scope.ts) refuses it. This is the one other identity `/mcp/report`
 * accepts, and it is strict: from the live herdr snapshot, never from the caller's claim, the pane must exist, be
 * stamped `shephrd_idea_job` / `shephrd_idea` with the id of a real idea folder, and run inside that folder
 * (`isIdeaPane`). `agent_session` is not required (a Codex job pane has none).
 */
export interface IdeaJobCaller {
  paneId: string;
  ideaId: string;
}

/** The idea a pane was started for, from its stamp in `snap` (the pane's tokens, then its agent's); null without one. */
export function ideaOfPane(snap: Pick<HerdrSnapshot, 'panes' | 'agents'>, paneId: string): string | null {
  const t = { ...(snap.panes.find((p) => p.pane_id === paneId)?.tokens ?? {}), ...(snap.agents.find((a) => a.pane_id === paneId)?.tokens ?? {}) };
  return t[IDEA_JOB_TOKEN] ?? t[IDEA_TOKEN] ?? null;
}

export function resolveIdeaJob(snap: Pick<HerdrSnapshot, 'panes' | 'agents'> | null, paneId: string, rootOf: (id: string) => string | null = (id) => ideasHome.root(id)): IdeaJobCaller | null {
  if (!snap) return null;
  const ideaId = ideaOfPane(snap, paneId);
  if (!ideaId || ideaId !== path.basename(ideaId)) return null;
  const root = rootOf(ideaId);
  if (!root || !isIdeaPane(snap, paneId, root)) return null;
  return { paneId, ideaId };
}

/** What an accepted Ideas report returns, after re-checking the idea now (not on the next tick). */
let livePipeline: IdeaPipeline | null = null;

/** The running Ideas pipeline (set by `ideasRouter`), so a report can re-check an idea at once. */
export const setLiveIdeaPipeline = (p: IdeaPipeline | null) => void (livePipeline = p);
export const liveIdeaPipeline = () => livePipeline;

export async function acknowledgeIdeaReport(c: IdeaJobCaller, pipeline: Pick<IdeaPipeline, 'recheckIdea'> | null): Promise<{ ok: true; idea: string; recheck: string | null; note: string }> {
  const stage = pipeline ? await pipeline.recheckIdea(c.ideaId).catch(() => null) : null;
  return {
    ok: true,
    idea: c.ideaId,
    recheck: stage,
    note: stage ? `received; re-checking ${stage}. Shephrd moves a stage on from its files, so you do not need to report again.` : 'received; nothing is running for this idea to re-check. Shephrd moves a stage on from its files.',
  };
}
