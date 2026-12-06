import type { Fleet } from '../fleet.ts';
import { cardSink, recordDecision } from '../workspace-agent/chat-ask.ts';
import { agentPane } from '../workspace-agent/routes.ts';
import type { WorkspaceAgents } from '../workspace-agent/agent.ts';
import { IssueOpener } from './issue.ts';
import { ProdWatchPipeline, deliveryTap, reportTap } from './pipeline.ts';

/** The live pipeline: cards through `recordDecision` as the Workspace agent, briefs into its inbox as `[prodwatch]`. */
export function livePipeline(fleet: Fleet, agents: Pick<WorkspaceAgents, 'get'>, now?: () => number): ProdWatchPipeline {
  const pipeline = new ProdWatchPipeline({
    raiseCard: async (workspaceId, body) => recordDecision(fleet, workspaceId, body, agentPane(workspaceId)),
    resolveCard: (workspaceId, card, reason) => void cardSink.resolve?.(workspaceId, card, reason),
    sendBrief: (workspaceId, text) => agents.get(workspaceId).report(text, 'prodwatch'),
    workspaceName: (id) => fleet.state.workspaces.find((w) => w.id === id)?.name ?? id,
    issues: new IssueOpener({ rootOf: (id) => fleet.state.workspaces.find((w) => w.id === id)?.root ?? null }),
    log: (m) => console.error(m),
    ...(now ? { now } : {}),
  });
  fleet.on('event', (ev) => pipeline.onEvent(ev));
  deliveryTap.delivered = (req) => pipeline.delivered(req);
  reportTap.reported = (r) => pipeline.reported(r);
  return pipeline;
}
