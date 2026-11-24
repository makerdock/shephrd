import fs from 'node:fs';
import path from 'node:path';
import type { NewIdeaResult, StartIdeaAgentResult } from '@shephrd/shared';
import type { Fleet } from '../fleet.ts';
import { type HerdrError, closeTab, createTab, createWorkspace, deliverWhenReady, getSnapshot, stampPane } from '../herdr/client.ts';
import { IDEAS_ROLE, IDEA_TOKEN, ROLE_TOKEN, ideaAgentPanes, ideasWorkspaceIds } from '../herdr/model.ts';
import type { HerdrSnapshot } from '../herdr/types.ts';
import { launchArgs } from '../hierarchy/harness.ts';
import { freeAgentName } from '../tabs/new-tab.ts';
import { acceptOwnWorktreeTrust, startWhenShellReady } from '../workspace-agent/sessions.ts';
import { attachmentPaths } from '../uploads/uploads.ts';
import { createIdea, readNewIdea } from './create.ts';
import { IDEA_ITEMS } from './idea-md.ts';
import { IdeaError, ideaRoot, ideasDirSetting, ideasHome } from './home.ts';
import { updateStoredIdea } from './store.ts';

/**
 * An idea's planning agent. Ideas get no Workspace (and no Workspace agent): Shephrd keeps one herdr workspace labelled
 * `Ideas`, rooted at the ideas folder, made on first need and found again by the `shephrd_role=ideas` stamp on its panes.
 * Each idea gets a tab there running Claude Code in the idea's folder, stamped `shephrd_idea=<id>`, and briefed with the
 * description and `ideaBrief()`. Fleet keeps that workspace out of `FleetState.workspaces`; the agent's chat is read
 * with `/agents/:paneId/content` (or `/ideas/:id/chat`) and messaged with `/agents/:paneId/prompt` (or `/ideas/:id/messages`).
 *
 * Its Claude Code asks whether to trust the idea's folder (new, or never opened): answered "Yes" only when the prompt
 * names that exact folder and the folder is a direct child of the ideas folder (the worktree check of sessions.ts,
 * applied to an idea folder; it is not widened).
 */

export const IDEAS_WORKSPACE_LABEL = 'Ideas';

/** The `start_idea_from_description` description, the same for the plugin's tool and the headless Workspace agent's. */
export const IDEA_TOOL_HELP =
  'Start a new product idea from a description, when the user describes something they might build that is not a repo yet ("I have an idea for…"). ' +
  'Shephrd makes a folder for it in the ideas folder (a fresh git repo with an IDEA.md: name, pitch, and a checklist of PRD, user flows, screens, logo & branding) and starts its own planning agent, which the user talks to on the Ideas page. ' +
  'It is not a Workspace or a Session: do not spawn one for it. Pass the description in the user\'s words; `name` only when they named it. Returns the idea id, folder and agent pane.';

/** What every idea agent is told, after the idea's own description. */
export function ideaBrief(idea: { id: string; name: string }): string {
  return [
    '---',
    `You are the planning agent for the idea "${idea.name}" in Shephrd. This folder (\`${idea.id}\`) is the idea: it is not a product repo yet, and there is no Workspace or Workspace agent above you.`,
    'IDEA.md is its source of truth: its name, its one-paragraph pitch, and a checklist of four items it needs before it graduates to a real project:',
    ...IDEA_ITEMS.map((s) => `- ${s.label} → \`${s.path}\``),
    'docs/brief/DESCRIPTION.md holds the original description and any attached images.',
    'Shephrd gates each item on the user\'s approval: produce an item into its path, then tell the user it is ready and what to look at. Never check an item (`[x]`) yourself: the user approves it in Shephrd, which checks it. Keep the rest of IDEA.md as it is; you may refine the pitch when the user agrees.',
    'Talk with the user here first: restate the idea in two or three lines and ask only what you need to write a good PRD. The shephrd MCP tools that report to a Workspace (report_to_workspace, report_plan) do not apply to you.',
  ].join('\n');
}

/** The first message an idea agent gets. */
export function firstMessage(idea: { id: string; name: string }, description: string | null): string {
  const intro = description?.trim()
    ? `A new idea, "${idea.name}":\n\n${description.trim()}`
    : `You are picking up the idea "${idea.name}" again. Read IDEA.md and what is under docs/ and design/ first.`;
  return `${intro}\n\n${ideaBrief(idea)}`;
}

/** The `Ideas` herdr workspace in a snapshot, if there is one. */
export function findIdeasWorkspace(snap: Pick<HerdrSnapshot, 'panes' | 'agents' | 'workspaces'>): string | null {
  const ids = ideasWorkspaceIds(snap);
  return snap.workspaces.find((w) => ids.has(w.workspace_id))?.workspace_id ?? null;
}

let ensuring: Promise<string> | null = null;

/** The `Ideas` herdr workspace's id, made (rooted at `dir`, its first pane stamped) when there is none. */
export function ensureIdeasWorkspace(fleet: Pick<Fleet, 'sync'>, dir: string): Promise<string> {
  ensuring ??= (async () => {
    const found = findIdeasWorkspace(await getSnapshot());
    if (found) return found;
    const { workspaceId } = await createWorkspace(dir, IDEAS_WORKSPACE_LABEL);
    // Stamped before the workspace-created hook settles (2.5 s), so auto-start and Fleet see it as the Ideas workspace.
    for (let i = 0; i < 10; i++) {
      const pane = (await getSnapshot()).panes.find((p) => p.workspace_id === workspaceId);
      if (pane) {
        await stampPane(pane.pane_id, { [ROLE_TOKEN]: IDEAS_ROLE });
        break;
      }
      await new Promise((r) => setTimeout(r, 200));
    }
    await fleet.sync().catch(() => {});
    return workspaceId;
  })().finally(() => {
    ensuring = null;
  });
  return ensuring;
}

/** Answer the idea agent's folder-trust prompt, only for a real direct child of the ideas folder that is an idea. */
export function acceptIdeaFolderTrust(paneId: string, root: string, dir: string) {
  if (path.dirname(root) !== dir || !ideaRoot(dir, path.basename(root))) return;
  acceptOwnWorktreeTrust(paneId, root);
}


/**
 * Start an idea's planning agent (or, with `restart`, close the running one and start a fresh one). `description` is
 * the new idea's description; omitted, the agent is told to pick the idea up from its files.
 */
export function startIdeaAgent(fleet: Pick<Fleet, 'sync'>, id: string, opts: { description?: string | null; restart?: boolean } = {}): Promise<StartIdeaAgentResult> {
  // One start per idea at a time: a second tap waits for the first and gets its agent.
  const running = starting.get(id);
  if (running) return running.then((r) => ({ ...r, started: false }));
  const p = startOnce(fleet, id, opts).finally(() => starting.delete(id));
  starting.set(id, p);
  return p;
}

const starting = new Map<string, Promise<StartIdeaAgentResult>>();

async function startOnce(fleet: Pick<Fleet, 'sync'>, id: string, opts: { description?: string | null; restart?: boolean }): Promise<StartIdeaAgentResult> {
  const dir = ideasHome.dir();
  const root = dir ? ideaRoot(dir, id) : null;
  if (!dir || !root) throw new IdeaError(404, 'No such idea');
  const idea = ideasHome.get(id)!;
  const snap = await getSnapshot();
  const running = ideaAgentPanes(snap).get(id);
  if (running) {
    const tabId = snap.agents.find((a) => a.pane_id === running)?.tab_id ?? snap.panes.find((p) => p.pane_id === running)?.tab_id ?? '';
    if (!opts.restart) return { paneId: running, tabId, started: false };
    if (tabId) await closeTab(tabId).catch(() => {});
  }
  const workspaceId = await ensureIdeasWorkspace(fleet, dir);
  const tab = await createTab(workspaceId, root, idea.name.slice(0, 48));
  try {
    await stampPane(tab.paneId, { [ROLE_TOKEN]: IDEAS_ROLE, [IDEA_TOKEN]: id });
    await startWhenShellReady(tab.paneId, 'claude', freeAgentName('claude', await getSnapshot()), launchArgs('claude'));
  } catch (err) {
    await closeTab(tab.tabId).catch(() => {});
    throw err;
  }
  acceptIdeaFolderTrust(tab.paneId, root, dir);
  deliverWhenReady(tab.paneId, firstMessage({ id, name: idea.name }, opts.description ?? null));
  updateStoredIdea(id, { agentPaneId: tab.paneId });
  await fleet.sync().catch(() => {});
  ideasHome.check(true);
  return { paneId: tab.paneId, tabId: tab.tabId, started: true };
}

/** Where uploads for a new idea or an idea chat are kept (`<dataDir>/uploads/_ideas`; no herdr workspace id has `_`). */
export const IDEAS_UPLOAD_KEY = '_ideas';

/**
 * `POST /api/ideas`, `start_idea_from_description` and the Workspace agent's tool: check the request, make the idea
 * (`create.ts`), start its planning agent with the description, and return it. The idea stays when its agent can't
 * start (herdr down): `agentError` says why, and `POST /api/ideas/:id/agent` starts it later. Throws `IdeaError` or
 * `UploadError` (bad attachments).
 */
export async function newIdea(fleet: Pick<Fleet, 'sync'>, body: unknown): Promise<NewIdeaResult> {
  const req = readNewIdea(body);
  const attachments = attachmentPaths(IDEAS_UPLOAD_KEY, req.attachments);
  let dir = ideasHome.dir();
  if (!dir) {
    // The ideas folder doesn't exist yet; `dir()` already refused a setting outside home.
    fs.mkdirSync(ideasDirSetting(), { recursive: true });
    dir = ideasHome.dir();
    if (!dir) throw new IdeaError(500, 'Could not create the ideas folder');
  }
  const made = await createIdea(dir, req, attachments);
  let agentError: string | null = null;
  try {
    await startIdeaAgent(fleet, made.id, { description: made.description });
  } catch (err) {
    const e = err as HerdrError;
    agentError = e.code === 'socket' ? `herdr isn't running, so the planning agent did not start (${e.message}). Start it later from the idea.` : e.message;
    console.error(`[ideas] the planning agent for ${made.id} did not start:`, agentError);
  }
  ideasHome.check(true);
  return { idea: ideasHome.get(made.id)!, agentError };
}
