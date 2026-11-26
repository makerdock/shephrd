import fs from 'node:fs';
import path from 'node:path';
import type { NewIdeaResult, StartIdeaAgentResult } from '@shephrd/shared';
import type { Fleet } from '../fleet.ts';
import { type HerdrError, closeTab, createTab, createWorkspace, deliverWhenReady, getSnapshot, readPane, sendKeys, stampPane } from '../herdr/client.ts';
import { IDEAS_ROLE, IDEA_TOKEN, ROLE_TOKEN, ideaAgentPanes, ideasWorkspaceIds } from '../herdr/model.ts';
import type { HerdrSnapshot } from '../herdr/types.ts';
import { launchArgs } from '../hierarchy/harness.ts';
import { freeAgentName } from '../tabs/new-tab.ts';
import { answerStartupPrompts, startWhenShellReady, startupAnswer } from '../workspace-agent/sessions.ts';
import { attachmentPaths } from '../uploads/uploads.ts';
import { createIdea, readNewIdea } from './create.ts';
import { aiNamer, type IdeaNamer } from './naming.ts';
import { IDEA_ITEMS } from './idea-md.ts';
import { IdeaError, ideaRoot, ideasDirSetting, ideasHome, isInside } from './home.ts';
import { updateStoredIdea } from './store.ts';
import { readHarnessSettings } from '../settings.ts';

/**
 * An idea's planning agent. Ideas get no Workspace (and no Workspace agent): Shephrd keeps one herdr workspace labelled
 * `Ideas`, rooted at the ideas folder, made on first need and found again by the `shephrd_role=ideas` stamp on its panes.
 * Each idea gets a tab there running Claude Code in the idea's folder, stamped `shephrd_idea=<id>`, and briefed with the
 * description and `ideaBrief()`. Fleet keeps that workspace out of `FleetState.workspaces`; the agent's chat is read
 * with `/agents/:paneId/content` (or `/ideas/:id/chat`) and messaged with `/agents/:paneId/prompt` (or `/ideas/:id/messages`).
 *
 * Its Claude Code asks whether to trust the idea's folder (new, or never opened): answered "Yes" only for a folder that
 * is a direct child of the ideas folder, and (#96) only on a pane Shephrd started for that idea (`isIdeaPane`: its stamp
 * and cwd), since Codex's trust screen never names the folder. Codex's hook review is answered "Continue without
 * trusting". The worktree check of sessions.ts (`acceptOwnWorktreeTrust`) is not widened.
 */

export const IDEAS_WORKSPACE_LABEL = 'Ideas';

/** The `start_idea_from_description` description, the same for the plugin's tool and the headless Workspace agent's. */
export const IDEA_TOOL_HELP =
  'Start a new product idea from a description, when the user describes something they might build that is not a repo yet ("I have an idea for…"). ' +
  'Shephrd makes a folder for it in the ideas folder (a fresh git repo with an IDEA.md: name, pitch, and a checklist of research, PRD, user flows, screens, a landing page, and the brand & design system) and starts its own planning agent, which the user talks to on the Ideas page. ' +
  'It is not a Workspace or a Session: do not spawn one for it. Pass the description in the user\'s words; `name` only when they named it. Returns the idea id, folder and agent pane.';

/**
 * What every idea agent is told, after the idea's own description. `started`: Shephrd has already started the
 * checklist's first item (its prompt follows the brief), so the agent gets on with it instead of waiting.
 */
export function ideaBrief(idea: { id: string; name: string; items?: readonly { id: string; label: string }[] }, opts: { started?: boolean } = {}): string {
  // The idea's own checklist (an older idea has no Research or Landing page), else every item.
  const specs = idea.items ? IDEA_ITEMS.filter((s) => idea.items!.some((i) => i.id === s.id)).map((s) => ({ ...s, label: idea.items!.find((i) => i.id === s.id)!.label })) : IDEA_ITEMS;
  return [
    '---',
    `You are the planning agent for the idea "${idea.name}" in Shephrd. This folder (\`${idea.id}\`) is the idea: it is not a product repo yet, and there is no Workspace or Workspace agent above you.`,
    `IDEA.md is its source of truth: its name, its one-paragraph pitch, and a checklist of ${specs.length} items it needs before it graduates to a real project:`,
    ...specs.map((s) => `- ${s.label} → \`${s.path}\``),
    'docs/brief/DESCRIPTION.md holds the original description and any attached images.',
    'Shephrd runs the checklist back to back with no approvals: it asks you for each item in turn, and checks it off once its file is written and you are idle. Never check an item (`[x]`) yourself. Keep the rest of IDEA.md as it is; you may refine the pitch.',
    'Do not ask the user questions or wait on them: nobody is watching these runs. Where a choice exists, make it yourself and note it (and the alternatives) under "Decisions & assumptions" in the doc. The user can open, edit or re-run any item afterwards.',
    opts.started
      ? 'Shephrd has already started the first checklist item (below): restate the idea in two or three lines, then do it. The shephrd MCP tools that report to a Workspace (report_to_workspace, report_plan) do not apply to you.'
      : 'Shephrd sends you the next checklist item itself: read IDEA.md and what is under docs/, then do what it asks. The shephrd MCP tools that report to a Workspace (report_to_workspace, report_plan) do not apply to you.',
  ].join('\n');
}

/**
 * The first message an idea agent gets. `kickoff`: the prompt of the checklist item Shephrd starts with it (one
 * message, so it can never arrive before the brief).
 */
export function firstMessage(idea: { id: string; name: string; items?: readonly { id: string; label: string }[] }, description: string | null, kickoff: string | null = null): string {
  const intro = description?.trim()
    ? `A new idea, "${idea.name}":\n\n${description.trim()}`
    : `You are picking up the idea "${idea.name}" again. Read IDEA.md and what is under docs/ and design/ first.`;
  return `${intro}\n\n${ideaBrief(idea, { started: !!kickoff })}${kickoff ? `\n\n---\n${kickoff}` : ''}`;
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

/** The stamp on an idea's Codex panes (`<idea id>`): not `shephrd_idea`, which marks its planning agent. */
export const IDEA_JOB_TOKEN = 'shephrd_idea_job';

/**
 * Whether `paneId` is a pane Shephrd started for the idea at `root`: stamped `shephrd_idea` or `shephrd_idea_job` with
 * that idea's id, and its cwd is the idea folder (or inside it).
 */
export function isIdeaPane(snap: Pick<HerdrSnapshot, 'panes' | 'agents'>, paneId: string, root: string): boolean {
  const pane = snap.panes.find((p) => p.pane_id === paneId);
  if (!pane) return false;
  const id = path.basename(root);
  const tokens = { ...(pane.tokens ?? {}), ...(snap.agents.find((a) => a.pane_id === paneId)?.tokens ?? {}) };
  if (tokens[IDEA_TOKEN] !== id && tokens[IDEA_JOB_TOKEN] !== id) return false;
  let cwd = pane.cwd;
  try {
    cwd = fs.realpathSync(pane.cwd);
  } catch {
    return false;
  }
  return cwd === root || isInside(cwd, root);
}

/**
 * Answer the startup questions of an idea's own pane (its planning agent, or a Codex job): the folder-trust screen
 * ("Yes"/"Trust and continue") and Codex's hook review (always "Continue without trusting": never trust hooks). Ideas
 * have no Workspace, so there is no "Needs you" card to answer them from. Only for a real direct child of the ideas
 * folder that is an idea, and only while the pane is still one Shephrd started for it (`isIdeaPane`, checked before
 * each answer): Codex's trust screen doesn't name the folder, so the pane's stamp and cwd stand in for it. Other folders
 * keep `acceptOwnWorktreeTrust`, unchanged.
 */
export function acceptIdeaFolderTrust(paneId: string, root: string, dir: string, snapshot: () => Promise<Pick<HerdrSnapshot, 'panes' | 'agents'>> = getSnapshot) {
  if (path.dirname(root) !== dir || !ideaRoot(dir, path.basename(root))) return;
  void answerStartupPrompts(paneId, async () => isIdeaPane(await snapshot(), paneId, root)).then((done) => {
    if (done.length) console.log(`[ideas] ${path.basename(root)}: answered ${done.join(' and ')} on ${paneId}`);
  });
}


/** When each pane's startup screen was last answered here, so a slow screen isn't answered twice. */
const answeredAt = new Map<string, number>();

/**
 * Answer the startup screen an idea's own agent is stuck on now (folder trust → "Yes", Codex hook review → "Continue
 * without trusting"), the same way and under the same checks as `acceptIdeaFolderTrust`: a real idea folder directly in
 * the ideas folder, on a pane Shephrd started for it (`isIdeaPane`). For a pane that got stuck after that watch ended
 * (the server restarted while the prompt was up, or it took longer than 3 min): the idea pipeline calls it on every
 * `blocked` idea pane. True when it typed an answer. Any other prompt is left for the user's card.
 */
export async function answerOwnStartupPrompt(
  paneId: string,
  root: string,
  dir: string,
  io: { read(paneId: string): Promise<string>; send(paneId: string, keys: string[]): Promise<unknown>; snapshot(): Promise<Pick<HerdrSnapshot, 'panes' | 'agents'>>; now(): number } = {
    read: (p) => readPane(p, 40),
    send: sendKeys,
    snapshot: getSnapshot,
    now: Date.now,
  },
): Promise<boolean> {
  if (path.dirname(root) !== dir || !ideaRoot(dir, path.basename(root))) return false;
  if (io.now() - (answeredAt.get(paneId) ?? 0) < 10_000) return true;
  const a = startupAnswer(await io.read(paneId));
  if (!a || !isIdeaPane(await io.snapshot(), paneId, root)) return false;
  await io.send(paneId, a.keys);
  answeredAt.set(paneId, io.now());
  console.log(`[ideas] ${path.basename(root)}: answered ${a.prompt} on ${paneId}`);
  return true;
}

/**
 * Start an idea's planning agent (or, with `restart`, close the running one and start a fresh one). `description` is
 * the new idea's description; omitted, the agent is told to pick the idea up from its files.
 */
export function startIdeaAgent(fleet: Pick<Fleet, 'sync'>, id: string, opts: { description?: string | null; restart?: boolean; kickoff?: string | null } = {}): Promise<StartIdeaAgentResult> {
  // One start per idea at a time: a second tap waits for the first and gets its agent.
  const running = starting.get(id);
  if (running) return running.then((r) => ({ ...r, started: false }));
  const p = startOnce(fleet, id, opts).finally(() => starting.delete(id));
  starting.set(id, p);
  return p;
}

const starting = new Map<string, Promise<StartIdeaAgentResult>>();

async function startOnce(fleet: Pick<Fleet, 'sync'>, id: string, opts: { description?: string | null; restart?: boolean; kickoff?: string | null }): Promise<StartIdeaAgentResult> {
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
    const kind = readHarnessSettings().orchestrator;
    await startWhenShellReady(tab.paneId, kind, freeAgentName(kind, await getSnapshot()), launchArgs(kind, workspaceId, { cwd: root, paneId: tab.paneId }));
  } catch (err) {
    await closeTab(tab.tabId).catch(() => {});
    throw err;
  }
  acceptIdeaFolderTrust(tab.paneId, root, dir);
  deliverWhenReady(tab.paneId, firstMessage({ id, name: idea.name, items: idea.items }, opts.description ?? null, opts.kickoff ?? null));
  updateStoredIdea(id, { agentPaneId: tab.paneId });
  await fleet.sync().catch(() => {});
  ideasHome.check(true);
  return { paneId: tab.paneId, tabId: tab.tabId, started: true };
}

/**
 * What starting an idea's checklist needs from the pipeline (pipeline.ts registers it in `IdeaPipeline.start`; tests
 * pass their own). `kickoff`: the first item's prompt, when it is a document item not yet running, and `started` to
 * record it running on the agent that got it; null when there is nothing to kick off. `startNext`: start the first
 * item that isn't done on an agent that is already running (`POST /ideas/:id/pipeline`).
 */
export interface IdeaChecklistHooks {
  kickoff(id: string): { prompt: string; started(paneId: string): Promise<void> } | null;
  startNext(id: string): Promise<unknown>;
}
export const ideaChecklist: { hooks: IdeaChecklistHooks | null } = { hooks: null };

/**
 * Start an idea's checklist: its planning agent and the first item that isn't done (the PRD for a new idea), the same
 * run `POST /ideas/:id/pipeline` starts. A new agent gets the item's prompt in its first message (after the
 * description and brief), so the two can't cross; an agent already running gets it from the pipeline. This is the one
 * way an idea starts: `POST /api/ideas`, `start_idea_from_description` and the Workspace agent's tool all come here.
 * Without a pipeline (tests, or the pipeline not started) it only starts the agent.
 */
export async function startIdeaChecklist(fleet: Pick<Fleet, 'sync'>, id: string, opts: { description?: string | null } = {}, hooks: IdeaChecklistHooks | null = ideaChecklist.hooks): Promise<StartIdeaAgentResult> {
  const kick = hooks?.kickoff(id) ?? null;
  const out = await startIdeaAgent(fleet, id, { description: opts.description ?? null, kickoff: kick?.prompt ?? null });
  try {
    if (kick && out.started) await kick.started(out.paneId);
    else if (hooks) await hooks.startNext(id);
  } catch (err) {
    // The agent is up; the checklist can still be started from the idea (`POST /ideas/:id/pipeline`).
    console.error(`[ideas] ${id}: the checklist did not start:`, (err as Error).message);
  }
  return out;
}

/** Where uploads for a new idea or an idea chat are kept (`<dataDir>/uploads/_ideas`; no herdr workspace id has `_`). */
export const IDEAS_UPLOAD_KEY = '_ideas';

/**
 * `POST /api/ideas`, `start_idea_from_description` and the Workspace agent's tool: check the request, make the idea
 * (`create.ts`), start its planning agent with the description, and return it. The idea stays when its agent can't
 * start (herdr down): `agentError` says why, and `POST /api/ideas/:id/agent` starts it later. Throws `IdeaError` or
 * `UploadError` (bad attachments).
 */
export async function newIdea(fleet: Pick<Fleet, 'sync'>, body: unknown, namer: IdeaNamer = aiNamer()): Promise<NewIdeaResult> {
  const req = readNewIdea(body);
  const attachments = attachmentPaths(IDEAS_UPLOAD_KEY, req.attachments);
  let dir = ideasHome.dir();
  if (!dir) {
    // The ideas folder doesn't exist yet; `dir()` already refused a setting outside home.
    fs.mkdirSync(ideasDirSetting(), { recursive: true });
    dir = ideasHome.dir();
    if (!dir) throw new IdeaError(500, 'Could not create the ideas folder');
  }
  // No name given: one AI call names it (about 5 s at most, else the description's first words).
  const made = await createIdea(dir, req, attachments, Date.now(), namer);
  let agentError: string | null = null;
  try {
    await startIdeaChecklist(fleet, made.id, { description: made.description });
  } catch (err) {
    const e = err as HerdrError;
    agentError = e.code === 'socket' ? `herdr isn't running, so the planning agent did not start (${e.message}). Start it later from the idea.` : e.message;
    console.error(`[ideas] the planning agent for ${made.id} did not start:`, agentError);
  }
  ideasHome.check(true);
  return { idea: ideasHome.get(made.id)!, agentError };
}
