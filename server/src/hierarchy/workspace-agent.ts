import type { NewTabResult, TabAgentKind, Workspace } from '@shephrd/shared';
import { closeTab, createTab, getSnapshot, deliverWhenReady, stampPane, startAgent } from '../herdr/client.ts';
import { LEVEL_TOKEN, WORKSPACE_AGENT_LABEL } from '../herdr/model.ts';
import { freeAgentName } from '../tabs/new-tab.ts';
import { launchArgs } from './harness.ts';

/**
 * Starting a Workspace's Workspace agent: the namespace-level supervisor for one repo folder. It is an ordinary
 * herdr tab whose Lead pane carries `shephrd_level=workspace`, so it survives Shephrd restarts and is found again
 * from the snapshot alone. Its first Message is its brief; the `shephrd` plugin supplies its tools and skill.
 */

export function workspaceAgentBrief(ws: Workspace): string {
  return [
    `You are the Workspace agent for ${ws.name}${ws.root ? ` (${ws.root})` : ''}, started by Shephrd. Use the shephrd-workspace skill.`,
    '',
    'You supervise every Project agent in this Workspace (one herdr tab per feature or bug) and can read their Workers.',
    '- Start with the shephrd MCP tool `hierarchy` to see the Projects, their plans and Workers.',
    '- Read any agent with `read_agent`; message a Project agent with `message_project`. Never type into a Worker directly: go through its Project agent.',
    '- When I ask for something new, write the PRD and start a Project with `start_project` rather than doing the work here.',
    '- Book alignment time with me with `book_meeting` when a Project needs decisions only I can make.',
    'Reply with one short line saying you are ready, then wait for me.',
  ].join('\n');
}

export async function startWorkspaceAgent(ws: Workspace, kind: TabAgentKind): Promise<NewTabResult> {
  const snap = await getSnapshot();
  const tab = await createTab(ws.id, ws.root, WORKSPACE_AGENT_LABEL);
  try {
    await stampPane(tab.paneId, { [LEVEL_TOKEN]: 'workspace' });
    await startAgent(tab.paneId, kind, freeAgentName(`${kind}-ws`, snap), 60_000, launchArgs(kind, ws.id, { cwd: ws.root ?? undefined, paneId: tab.paneId }));
    // Sent once the agent is ready: it may first block on a prompt you answer (folder trust).
    deliverWhenReady(tab.paneId, workspaceAgentBrief(ws));
    return { tabId: tab.tabId, paneId: tab.paneId };
  } catch (err) {
    await closeTab(tab.tabId).catch(() => {});
    throw err;
  }
}
