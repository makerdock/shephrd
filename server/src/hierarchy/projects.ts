import type { NewTabResult, RunnerChosenBy, RunnerCode, TabAgentKind, Workspace } from '@shephrd/shared';
import { closeTab, createTab, deliverWhenReady, getSnapshot, stampPane } from '../herdr/client.ts';
import { startWhenShellReady } from '../workspace-agent/sessions.ts';
import { freeAgentName, tabLabelFrom, withImagePaths } from '../tabs/new-tab.ts';
import { firstMessageArgs, launchArgs, rolePreamble, trustWorktreeFolder, unattendedArgs, writePromptFile } from './harness.ts';
import { RUNNER_BY_TOKEN, RUNNER_CODE_TOKEN, RUNNER_REASON_TOKEN } from '../herdr/model.ts';
import { capacityFallback } from '../cloud/default-runner.ts';
import { CloudError } from '../cloud/lifecycle.ts';
import { readHarnessSettings } from '../settings.ts';

/**
 * Starting a Project: a herdr tab in the Workspace's root with an agent in it, `prompt` as its first Message.
 * Used by the app's "Start project" (`POST /workspaces/:id/tabs`) and by the Workspace agent's `start_project` tool.
 * The tab is closed again if the agent fails to start.
 */
/** Why a local Project runs on this machine (`chooseRunner`'s choice), stamped on its pane so its row can say so. */
export interface ProjectPlacement {
  reason: string;
  by: RunnerChosenBy;
  code: RunnerCode;
}

export async function startProject(ws: Workspace, kind: TabAgentKind, prompt: string, imagePaths: string[] = [], label?: string, placement?: ProjectPlacement): Promise<NewTabResult> {
  const name = freeAgentName(kind, await getSnapshot());
  const tab = await createTab(ws.id, ws.root, label?.trim() || tabLabelFrom(prompt));
  try {
    if (placement) await stampPane(tab.paneId, { [RUNNER_REASON_TOKEN]: placement.reason.slice(0, 300), [RUNNER_BY_TOKEN]: placement.by, [RUNNER_CODE_TOKEN]: placement.code });
    // Same launch path as a Session: pre-trust the folder, non-interactive permission mode, and the first message
    // through the harness's own prompt mechanism where it has one (`firstMessageArgs`; OpenCode falls back to typed).
    const first = `${rolePreamble(kind, ws.name)}${withImagePaths(prompt, imagePaths)}`;
    let launch: string[] | null = null;
    try {
      launch = firstMessageArgs(kind, writePromptFile(`project-${tab.tabId}`, first));
    } catch {
      launch = null;
    }
    if (ws.root) trustWorktreeFolder(kind, ws.root);
    // A new tab's shell takes a moment to come up, and herdr refuses `agent.start` until it has (as for a Session).
    await startWhenShellReady(tab.paneId, kind, name, [...launchArgs(kind, ws.id, { cwd: ws.root, paneId: tab.paneId }), ...unattendedArgs(kind), ...(launch ?? [])]);
    // A harness with no launch-time prompt gets it typed once the agent can take it.
    if (!launch) deliverWhenReady(tab.paneId, first);
    return { tabId: tab.tabId, paneId: tab.paneId };
  } catch (err) {
    await closeTab(tab.tabId).catch(() => {});
    throw err;
  }
}

/** How `startProjectAs` starts the Project: a local tab, or a cloud Session (tests pass their own). */
export interface ProjectStarters {
  local(ws: Workspace, kind: TabAgentKind, prompt: string, label?: string, placement?: ProjectPlacement): Promise<unknown>;
  cloud(ws: Workspace, input: { title: string; prompt: string; request: string }): Promise<unknown>;
}

/**
 * `start_project` for a caller `scope.ts` already allowed: when the caller itself runs in a cloud box (its Orchestrator
 * is a cloud Session), the new Project is a cloud Session too, so work started from a box stays off this Mac. Otherwise
 * the usual local tab, unless `preferCloud` (Settings → Instabox is on and this repo can run in a box). A cloud Session
 * runs Claude Code only.
 */
export function startProjectAs(caller: { workspace: Workspace; orchestrator: { session?: { cloud?: unknown } | null } }, kind: TabAgentKind | undefined, prompt: string, label: string | undefined, starters: ProjectStarters, preferCloud = false): Promise<unknown> {
  if (!caller.orchestrator.session?.cloud && !preferCloud) return starters.local(caller.workspace, kind ?? readHarnessSettings().orchestrator, prompt, label);
  // A cloud Session runs Claude Code only; an omitted `kind` is not a choice, the configured default never reaches here.
  if (kind !== undefined && kind !== 'claude') throw new Error('A Project started from a cloud box is a cloud Session, which runs Claude Code only; drop `kind`.');
  const title = label?.trim() || tabLabelFrom(prompt);
  const started = starters.cloud(caller.workspace, { title, prompt, request: (prompt.split('\n')[0] ?? prompt).slice(0, 200) });
  // The cloud caps refused a box (429): this machine takes it, with the reason on its pane. A box caller keeps its Projects off this Mac.
  if (caller.orchestrator.session?.cloud) return started;
  return Promise.resolve(started).catch((err: unknown) => {
    if (!(err instanceof CloudError && err.status === 429)) throw err;
    const c = capacityFallback();
    return starters.local(caller.workspace, kind ?? readHarnessSettings().orchestrator, prompt, label, { reason: c.reason, by: c.chosenBy, code: c.code });
  });
}
