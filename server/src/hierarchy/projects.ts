import type { NewTabResult, TabAgentKind, Workspace } from '@shephrd/shared';
import { closeTab, createTab, deliverWhenReady, getSnapshot, startAgent } from '../herdr/client.ts';
import { freeAgentName, tabLabelFrom, withImagePaths } from '../tabs/new-tab.ts';
import { launchArgs, rolePreamble } from './harness.ts';

/**
 * Starting a Project: a herdr tab in the Workspace's root with an agent in it, `prompt` as its first Message.
 * Used by the app's "Start project" (`POST /workspaces/:id/tabs`) and by the Workspace agent's `start_project` tool.
 * The tab is closed again if the agent fails to start.
 */
export async function startProject(ws: Workspace, kind: TabAgentKind, prompt: string, imagePaths: string[] = [], label?: string): Promise<NewTabResult> {
  const name = freeAgentName(kind, await getSnapshot());
  const tab = await createTab(ws.id, ws.root, label?.trim() || tabLabelFrom(prompt));
  try {
    await startAgent(tab.paneId, kind, name, 60_000, launchArgs(kind, ws.id, { cwd: ws.root, paneId: tab.paneId }));
    // Sent once the agent is ready: it may first block on a prompt you answer (folder trust).
    deliverWhenReady(tab.paneId, `${rolePreamble(kind, ws.name)}${withImagePaths(prompt, imagePaths)}`);
    return { tabId: tab.tabId, paneId: tab.paneId };
  } catch (err) {
    await closeTab(tab.tabId).catch(() => {});
    throw err;
  }
}
