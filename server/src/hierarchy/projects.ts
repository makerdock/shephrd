import type { NewTabResult, TabAgentKind, Workspace } from '@shephrd/shared';
import { closeTab, createTab, deliverWhenReady, getSnapshot, startAgent } from '../herdr/client.ts';
import { freeAgentName, tabLabelFrom, withImagePaths } from '../tabs/new-tab.ts';
import { launchArgs, rolePreamble } from './harness.ts';
import { readHarnessSettings } from '../settings.ts';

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

/** How `startProjectAs` starts the Project: a local tab, or a cloud Session (tests pass their own). */
export interface ProjectStarters {
  local(ws: Workspace, kind: TabAgentKind, prompt: string, label?: string): Promise<unknown>;
  cloud(ws: Workspace, input: { title: string; prompt: string; request: string }): Promise<unknown>;
}

/**
 * `start_project` for a caller `scope.ts` already allowed: when the caller itself runs in a cloud box (its Orchestrator
 * is a cloud Session), the new Project is a cloud Session too, so work started from a box stays off this Mac. Otherwise
 * the usual local tab. A cloud Session runs Claude Code only.
 */
export function startProjectAs(caller: { workspace: Workspace; orchestrator: { session?: { cloud?: unknown } | null } }, kind: TabAgentKind | undefined, prompt: string, label: string | undefined, starters: ProjectStarters): Promise<unknown> {
  if (!caller.orchestrator.session?.cloud) return starters.local(caller.workspace, kind ?? readHarnessSettings().orchestrator, prompt, label);
  // A cloud Session runs Claude Code only; an omitted `kind` is not a choice, the configured default never reaches here.
  if (kind !== undefined && kind !== 'claude') throw new Error('A Project started from a cloud box is a cloud Session, which runs Claude Code only; drop `kind`.');
  const title = label?.trim() || tabLabelFrom(prompt);
  return starters.cloud(caller.workspace, { title, prompt, request: (prompt.split('\n')[0] ?? prompt).slice(0, 200) });
}
