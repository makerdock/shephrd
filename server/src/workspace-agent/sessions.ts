import { execFile } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { promisify } from 'node:util';
import { mkdir } from 'node:fs/promises';
import path from 'node:path';
import type { ClosedSession, Orchestrator, RequestRecord, TabAgentKind, WorkKind, Workspace } from '@shephrd/shared';
import { config } from '../config.ts';
import type { Fleet } from '../fleet.ts';
import { closeTab, createTab, deliverWhenReady, getSnapshot, promptAgent, readPane, removeWorktree, sendKeys, stampPane, startAgent } from '../herdr/client.ts';
import { locateOptions } from '../prompts/answer.ts';
import { BRANCH_TOKEN, KIND_TOKEN, PARENT_TOKEN, REQUEST_TOKEN } from '../herdr/model.ts';
import { freeAgentName } from '../tabs/new-tab.ts';
import { getRequest, newRequest, remember, saveRequest } from './ledger.ts';
import { markActed } from './phase.ts';
import { recordClosed, setWorktreeKept } from './archive.ts';

/**
 * Sessions: the herdr work the Workspace agent spawns, routes to and closes. A Session is a new tab in its Workspace's own
 * herdr workspace, running Claude Code (or another harness) in a git worktree on its own branch (`feat/…` or `fix/…`,
 * from the Workspace agent's feature/bug call), stamped `shephrd_parent` / `shephrd_request` / `shephrd_branch` /
 * `shephrd_kind`, which makes it a Project of the Workspace in the model. A repo with no commits has nothing to branch
 * from, so there the Session runs in the primary checkout and commits nothing until you say so. Otherwise the primary
 * checkout and main are never written to.
 *
 * Older Sessions were their own herdr worktree workspaces (`herdr worktree create`); closing one still removes that.
 */

const run = promisify(execFile);

/** What each Session's first prompt ends with, so it reports back. */
export const REPORTING_FOOTER = [
  '',
  '---',
  'You are a Session started by the Workspace agent in Shephrd, in your own git worktree and branch. Work only here; never touch main or the primary checkout.',
  'Report back with the shephrd MCP tool `report_to_workspace` (if you have it) when you start, when you are blocked on a decision, when you open a PR, and when you are done. Shephrd also tells the Workspace agent when you go idle or blocked.',
  'When the work is delivered, end with a short summary of what changed and where (branch, PR).',
].join('\n');

/** The footer for a Session in a repo with no commits: it shares the primary checkout, so it must not commit on its own. */
const NO_COMMITS_FOOTER = [
  '',
  '---',
  'You are a Session started by the Workspace agent in Shephrd. This repository has no commits yet, so there was nothing to branch from: you are working in the primary checkout, possibly beside other Sessions. Make your changes but do not commit, and do not create branches; say in your summary which files you changed so the user can make the first commit.',
  'Report back with the shephrd MCP tool `report_to_workspace` (if you have it) when you start, when you are blocked on a decision, and when you are done. Shephrd also tells the Workspace agent when you go idle or blocked.',
].join('\n');

/** How a Session should approach its work, by the Workspace agent's feature/bug call. Goes before the refined prompt. */
export const KIND_BRIEF: Record<WorkKind, string> = {
  bug: 'Type: bug fix. Reproduce the bug first and say how you reproduced it. Find the root cause instead of patching the symptom, fix it, add a regression test where the project has tests, verify the fix, and open a PR titled `fix: …`.',
  feature: 'Type: feature. Restate the goal and acceptance criteria in a line or two, build it in small verified steps, check it end to end, and open a PR titled `feat: …`. If it turns out to be several independent tickets, plan it with fleet-planner and run it with fleet-dispatch.',
};

const slugify = (s: string) =>
  s
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 40) || 'task';

/** The remote default branch to cut Sessions from (`origin/main`), else the local HEAD. */
async function baseRef(root: string): Promise<string> {
  try {
    await run('git', ['-C', root, 'fetch', '--quiet', 'origin'], { timeout: 30_000 });
  } catch {
    // Offline or no remote: cut from what is local.
  }
  try {
    const { stdout } = await run('git', ['-C', root, 'symbolic-ref', '--short', 'refs/remotes/origin/HEAD'], { timeout: 5000 });
    if (stdout.trim()) return stdout.trim();
  } catch {
    // No origin/HEAD.
  }
  return 'HEAD';
}

/** A new workspace's shell takes a moment to come up; herdr refuses `agent.start` until it has ("not an available shell"). */
export async function startWhenShellReady(paneId: string, kind: TabAgentKind | string, name: string, args: string[] = []) {
  for (let i = 0; ; i++) {
    try {
      return await startAgent(paneId, kind, name, 60_000, args);
    } catch (err) {
      if (i >= 20 || !/not an available shell/i.test((err as Error).message)) throw err;
      await new Promise((r) => setTimeout(r, 500));
    }
  }
}

/**
 * Claude Code asks whether to trust a folder it hasn't seen, and a Session's worktree is always new. It is a checkout of
 * your own repo that Shephrd just made, so its prompt is answered "Yes" — only when the prompt names that exact path.
 * (herdr's `trust_repository` is herdr's own repo trust and doesn't reach Claude Code.) Watches for 60 s.
 */
export function acceptOwnWorktreeTrust(paneId: string, worktreePath: string) {
  const deadline = Date.now() + 60_000;
  const tick = async () => {
    const screen = await readPane(paneId, 40).catch(() => '');
    if (/trust this folder/i.test(screen) && screen.includes(worktreePath.split('/').slice(-1)[0]!) && screen.replace(/\s+/g, '').includes(worktreePath.replace(/\s+/g, ''))) {
      const where = locateOptions(screen, ['No, exit', 'Yes, I trust this folder']);
      if (where) {
        const d = 1 - where.cursor;
        await sendKeys(paneId, [...Array(Math.abs(d)).fill(d > 0 ? 'down' : 'up'), 'enter']).catch(() => {});
        return;
      }
    }
    if (Date.now() < deadline) setTimeout(() => void tick(), 1000);
  };
  setTimeout(() => void tick(), 1000);
}

export interface Spawned {
  orchestratorId: string;
  paneId: string;
  herdrWorkspaceId: string;
  /** Null when the repo has no commits and the Session runs in the primary checkout. */
  branch: string | null;
  path: string;
  requestId: string;
  kind: WorkKind;
  /** False when the repo has no commits yet: the Session shares the primary checkout and won't commit. */
  worktree: boolean;
}

/** Whether the repo has a commit to branch from. */
async function hasCommits(root: string): Promise<boolean> {
  try {
    await run('git', ['-C', root, 'rev-parse', '--verify', '--quiet', 'HEAD'], { timeout: 5000 });
    return true;
  } catch {
    return false;
  }
}

/** Where a Session's worktree goes: `<dataDir>/worktrees/<workspace>/<branch>`, outside the repo so it stays clean. */
const worktreeDir = (ws: Workspace, branch: string) => path.join(config.dataDir, 'worktrees', slugify(ws.name), branch.replace(/\//g, '-'));

export async function spawnSession(
  ws: Workspace,
  opts: { title: string; prompt: string; request: string; kind: WorkKind; requestId?: string; harness?: TabAgentKind },
): Promise<Spawned> {
  if (!ws.root) throw new Error(`${ws.name} has no folder`);
  const root = ws.root;
  const existing = opts.requestId ? getRequest(opts.requestId) : null;
  // The ledger entry is written only once the Session is up; until then the branch carries a random suffix.
  const tag = existing?.id.slice(-4) ?? randomUUID().slice(0, 4);
  const committed = await hasCommits(root);
  const branch = committed ? `${opts.kind === 'bug' ? 'fix' : 'feat'}/${slugify(opts.title)}-${tag}` : null;
  let cwd = root;
  if (branch) {
    cwd = worktreeDir(ws, branch);
    await mkdir(path.dirname(cwd), { recursive: true });
    await run('git', ['-C', root, 'worktree', 'add', '-b', branch, cwd, await baseRef(root)], { timeout: 60_000 });
  }
  const kind = opts.harness ?? 'claude';
  let req: RequestRecord | null = null;
  let tab: { tabId: string; paneId: string } | null = null;
  try {
    req = existing ?? newRequest(ws.id, opts.request, opts.prompt);
    tab = await createTab(ws.id, cwd, opts.title.slice(0, 48));
    await stampPane(tab.paneId, { [PARENT_TOKEN]: ws.id, [REQUEST_TOKEN]: req.id, [KIND_TOKEN]: opts.kind, ...(branch ? { [BRANCH_TOKEN]: branch } : {}) });
    await startWhenShellReady(tab.paneId, kind, freeAgentName(kind, await getSnapshot()));
  } catch (err) {
    // Leave nothing half-made behind: the tab and the new (empty) worktree and branch go, and a new request is cancelled.
    if (tab) await closeTab(tab.tabId).catch(() => {});
    if (branch) {
      await run('git', ['-C', root, 'worktree', 'remove', '--force', cwd]).catch(() => {});
      await run('git', ['-C', root, 'branch', '-D', branch]).catch(() => {});
    }
    if (!existing && req) {
      req.status = 'cancelled';
      saveRequest(req);
    }
    throw err;
  }
  if (branch) acceptOwnWorktreeTrust(tab.paneId, cwd);
  deliverWhenReady(tab.paneId, `${KIND_BRIEF[opts.kind]}\n\n${opts.prompt}${branch ? REPORTING_FOOTER : NO_COMMITS_FOOTER}`);
  req.prompt ??= opts.prompt;
  req.kind = opts.kind;
  req.status = 'in-progress';
  req.sessions.push({ orchestratorId: tab.tabId, paneId: tab.paneId, label: opts.title });
  saveRequest(req);
  remember({
    kind: 'note',
    ref: req.id,
    workspaceId: ws.id,
    text: `${opts.kind === 'bug' ? 'Bug' : 'Feature'} Session "${opts.title}" (${branch ?? 'primary checkout, no commits yet'}, ${tab.tabId}) started for request ${req.id}: ${opts.request}`,
  });
  return { orchestratorId: tab.tabId, paneId: tab.paneId, herdrWorkspaceId: ws.id, branch, path: cwd, requestId: req.id, kind: opts.kind, worktree: !!branch };
}

/** Route a refined prompt to an existing Session (or any Project of the Workspace) and log it on the request. */
export async function sendToSession(o: Orchestrator, prompt: string, request: { text: string; requestId?: string } | null): Promise<string | null> {
  await promptAgent(o.leadPaneId, `[from the Workspace agent] ${prompt}`);
  markActed(o.id);
  if (!request) return null;
  const req = (request.requestId && getRequest(request.requestId)) || newRequest(o.workspaceId, request.text, prompt);
  if (!req.sessions.some((s) => s.orchestratorId === o.id)) req.sessions.push({ orchestratorId: o.id, paneId: o.leadPaneId, label: o.name });
  if (req.status === 'open') req.status = 'in-progress';
  saveRequest(req);
  return req.id;
}

export type CloseOutcome =
  | { closed: true; closedId: string; removedWorktree: boolean; kept: string[] }
  | { closed: false; reason: string };

/**
 * Why a worktree can't be removed without losing something: uncommitted files, or commits not on its upstream (no
 * upstream at all counts). Empty means it is safe to remove — everything is on the remote.
 */
export async function unsaved(checkout: string): Promise<string[]> {
  const out: string[] = [];
  const status = await run('git', ['-C', checkout, 'status', '--porcelain'], { timeout: 15_000 }).then((r) => r.stdout.trim(), () => null);
  if (status === null) return ['not a readable git checkout'];
  if (status) out.push(`${status.split('\n').length} uncommitted file${status.split('\n').length === 1 ? '' : 's'}`);
  const ahead = await run('git', ['-C', checkout, 'rev-list', '--count', '@{u}..HEAD'], { timeout: 15_000 }).then((r) => Number(r.stdout.trim()), () => null);
  if (ahead === null) out.push('branch not pushed');
  else if (ahead > 0) out.push(`${ahead} unpushed commit${ahead === 1 ? '' : 's'}`);
  return out;
}

/**
 * Close a Project or Session. Never asks, and closing is reversible:
 *
 * - It is recorded first (`recordClosed`): name, folder, branch, the agent's own session id, request, PRs — so
 *   `reopenSession` can start the same conversation again in a new tab.
 * - A Session's worktree is removed only when everything in it is on the remote; otherwise it stays on disk
 *   (`kept` says why) and reopening picks it up as it was. The primary checkout is never touched.
 * - Now: work is never parked. With uncommitted or unpushed work it refuses (the Workspace agent gets it committed
 *   and PR'd first) unless `discard`, which force-removes the worktree; committed work stays on its local branch.
 * - It refuses only while the agent is mid-turn (closing would cut it off).
 *
 * Before closing became reversible: "Close a Session (or Project) tab once its request is done. The Close check runs
 * first; any `warn` finding (uncommitted or unpushed work, an open PR, a working agent) stops it unless `force`. A
 * Session's worktree is removed too (git refuses a dirty one unless forced); a plain Project tab is just closed."
 */
export async function closeSession(
  fleet: Fleet,
  o: Orchestrator,
  opts: { reason: string; auto?: boolean; prs?: ClosedSession['prs']; discard?: boolean },
): Promise<CloseOutcome> {
  const lead = o.agents.find((a) => a.paneId === o.leadPaneId) ?? o.agents[0];
  if (lead?.status === 'working') return { closed: false, reason: `"${o.name}" is working right now; closing would cut it off.` };
  const root = fleet.state.workspaces.find((w) => w.id === o.workspaceId)?.root ?? null;
  const cwd = o.session?.path || lead?.cwd || root || '';
  const isWorktree = !!(o.session?.branch && o.session.path && root && path.resolve(o.session.path) !== path.resolve(root));
  const unsavedWork = isWorktree ? await unsaved(cwd) : [];
  // Work is never parked: unsaved work gets committed and PR'd first, or dropped on purpose (`discard`).
  if (unsavedWork.length && !opts.discard) {
    return { closed: false, reason: `"${o.name}" has ${unsavedWork.join(', ')}. Have it commit, push and open a PR, or close with discard: true to drop it.` };
  }
  const kept: string[] = [];
  const closedId = recordClosed({
    workspaceId: o.workspaceId,
    name: o.name,
    orchestratorId: o.id,
    agentKind: lead?.kind ?? 'claude',
    agentSessionId: lead?.sessionId ?? null,
    cwd,
    branch: o.session?.branch ?? null,
    isWorktree,
    worktreeKept: isWorktree && kept.length > 0,
    kept,
    requestId: o.session?.requestId ?? null,
    kind: o.session?.kind ?? null,
    prs: opts.prs ?? [],
    reason: opts.reason,
    auto: !!opts.auto,
  });
  let removedWorktree = false;
  if (o.session && !o.session.inTab) {
    // An older Session: its own herdr worktree workspace.
    await removeWorktree(o.session.herdrWorkspaceId, !!opts.discard);
    removedWorktree = true;
  } else {
    await closeTab(o.id);
    if (isWorktree && root) {
      // Forced only when you chose to drop its work (`discard`); otherwise never forced: git refuses if something changed in between, and then the worktree simply stays.
      removedWorktree = await run('git', ['-C', root, 'worktree', 'remove', ...(opts.discard ? ['--force'] : []), cwd], { timeout: 60_000 }).then(
        () => true,
        (err) => {
          console.error(`[sessions] worktree remove ${cwd} failed:`, (err as Error).message);
          return false;
        },
      );
      if (!removedWorktree) setWorktreeKept(closedId, ['git refused to remove it']);
    }
  }
  const req = o.session?.requestId ? getRequest(o.session.requestId) : null;
  if (req) {
    const open = req.sessions.filter((s) => s.orchestratorId !== o.id && fleet.orchestrators().some((x) => x.id === s.orchestratorId));
    if (!open.length && req.status !== 'cancelled') req.status = 'done';
    saveRequest(req);
    remember({ kind: 'note', ref: req.id, workspaceId: req.workspaceId, text: `Session "${o.name}" closed${opts.auto ? ' automatically' : ''} (${opts.reason}); request ${req.id} is ${req.status}.` });
  }
  return { closed: true, closedId, removedWorktree, kept };
}

/** An agent's recent conversation as plain text for a model to read (transcript when readable, else its terminal). */
export async function readAgentText(fleet: Fleet, paneId: string, messages = 40): Promise<string> {
  const content = await fleet.content(paneId);
  if (!content) return `${paneId}: no such agent`;
  if (content.mode === 'terminal') return content.text.split('\n').slice(-messages * 3).join('\n');
  return content.messages
    .slice(-messages)
    .map((m) => {
      const tools = m.tools?.length ? ` [${m.tools.map((t) => `${t.name}${t.hint ? ` ${t.hint}` : ''}${t.state === 'error' ? ' (failed)' : ''}`).join('; ')}]` : '';
      return `${m.role.toUpperCase()}: ${m.text.slice(0, 1500)}${tools}`;
    })
    .join('\n\n');
}
