import { execFile } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { promisify } from 'node:util';
import type { SpawnWorkerResult, Workspace } from '@shephrd/shared';
import { deliverWhenReady, getSnapshot, stampPane } from '../herdr/client.ts';
import { type CloudSpawned, type CloudWorkerInput, FLEET_PARENT_TOKEN, FLEET_ROLE_TOKEN, cloudWorkerFooter, startCloudWorker } from '../cloud/session.ts';
import { originDefault, originRepo } from '../cloud/repo.ts';
import { freeAgentName } from '../tabs/new-tab.ts';
import { startWhenShellReady } from '../workspace-agent/sessions.ts';
import { createWorkerWorktree } from './worker-worktree.ts';
import { firstMessageArgs, launchArgs, trustWorktreeFolder, unattendedArgs, writePromptFile } from './harness.ts';
import { type Caller, ScopeError } from './scope.ts';
import { readHarnessSettings } from '../settings.ts';

/**
 * `spawn_worker` (`POST /api/mcp/workers`): a Project agent hands one slice of its work to a Worker, and the core makes
 * it. Who may is `scope.ts`'s call, unchanged: the caller is whatever pane `resolveCaller` says it is (from a box, the
 * mirror pane), and only a Project agent spawns Workers (a Worker can't, the Workspace agent starts Projects instead).
 *
 * - **Cloud Project** (the caller's Orchestrator is a cloud Session): a sibling box under the same caps
 *   (`cloud/session.ts` `startCloudWorker`), its own ☁︎ mirror tab stamped `fleet_parent=<caller pane>`. Boxes never
 *   nest and never hold Instabox credentials: the box only asked, through the call channel.
 * - **Local Project**: there was no server-side Worker spawn before this (fleet-dispatch made Workers with the herdr
 *   CLI). This reuses the pieces a Session spawn uses: herdr `worktree.create` (`createWorktree`, a trusted worktree
 *   workspace on a new branch), the same `fleet_parent` / `fleet_role=task` stamp, `startWhenShellReady` with the
 *   Workspace's `launchArgs`, and `deliverWhenReady` for the brief.
 *
 * Either way the hierarchy then lists the Worker under the caller's Project (`herdr/model.ts` `spawnCountsByTab`).
 */

const run = promisify(execFile);

export interface WorkerArgs {
  title: string;
  brief: string;
  /** A branch name to use instead of `feat/<title>-<id>`. */
  branch?: string;
  /** What to cut the branch from; default the Project's own branch (when it is on origin, for a box), else the default branch. */
  base?: string;
}

const MAX_TITLE = 80;
const MAX_BRIEF = 20_000;
const BRANCH_RE = /^[A-Za-z0-9][A-Za-z0-9._/-]{0,99}$/;

function branchArg(v: unknown, key: string): string | undefined {
  if (v === undefined || v === null || v === '') return undefined;
  if (typeof v !== 'string' || !BRANCH_RE.test(v) || v.includes('..') || v.includes('//') || v.endsWith('/') || v.endsWith('.lock')) {
    throw new ScopeError(400, `${key}: not a valid branch name`);
  }
  return v;
}

/** The tool's args, validated and length-capped (they may come from a box: untrusted). */
export function readWorkerArgs(body: unknown): WorkerArgs {
  const b = (body ?? {}) as Record<string, unknown>;
  if (typeof b.title !== 'string' || !b.title.trim()) throw new ScopeError(400, 'title is required');
  if (typeof b.brief !== 'string' || !b.brief.trim()) throw new ScopeError(400, 'brief is required: what the Worker should do, in full');
  if (b.brief.length > MAX_BRIEF) throw new ScopeError(400, `brief is over ${MAX_BRIEF} characters; link the PRD or ticket instead`);
  const branch = branchArg(b.branch, 'branch');
  if (branch && /^(main|master)$/.test(branch)) throw new ScopeError(400, 'branch: a Worker never works on main');
  return { title: b.title.trim().replace(/\s+/g, ' ').slice(0, MAX_TITLE), brief: b.brief.trim(), branch, base: branchArg(b.base, 'base') };
}

/** Only a Project agent spawns Workers. */
export function assertCanSpawnWorker(c: Caller) {
  if (c.level === 'worker') throw new ScopeError(403, "a Worker can't spawn Workers; ask your Project agent (report_to_workspace) to split the work");
  if (c.level === 'workspace') throw new ScopeError(403, 'the Workspace agent starts Projects (start_project), not Workers');
}

const slug = (s: string) =>
  s
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 40) || 'task';

export interface WorkerDeps {
  cloud(input: CloudWorkerInput): Promise<CloudSpawned>;
  local(input: { ws: Workspace; parentPaneId: string; parentName: string; title: string; branch: string; base: string; brief: string }): Promise<{ workerId: string; paneId: string; tabId: string }>;
  repo(root: string): Promise<string | null>;
  defaultBase(root: string): Promise<string>;
  /** Whether `origin` has this branch (a box can only cut from what is pushed). */
  onOrigin(root: string, branch: string): Promise<boolean>;
  /** The branch checked out at `dir`, for a local Project that isn't a Session. */
  currentBranch(dir: string): Promise<string | null>;
  id(): string;
}

/** Spawn a Worker under the caller's Project (see the file comment). Throws `ScopeError` / `CloudError` with a status. */
export async function spawnWorker(c: Caller, args: WorkerArgs, deps: WorkerDeps = realDeps): Promise<SpawnWorkerResult> {
  assertCanSpawnWorker(c);
  const ws = c.workspace;
  if (!ws.root) throw new ScopeError(400, `${ws.name} has no folder`);
  const tag = deps.id();
  const branch = args.branch ?? `feat/${slug(args.title)}-${tag.slice(-4)}`;
  const parentBranch = c.orchestrator.session?.branch ?? null;
  const parentName = c.orchestrator.name;

  if (c.orchestrator.session?.cloud) {
    const repo = await deps.repo(ws.root);
    if (!repo) throw new ScopeError(400, `${ws.name} has no GitHub origin remote, so a Worker's box has nothing to clone`);
    const base = args.base ?? (parentBranch && (await deps.onOrigin(ws.root, parentBranch)) ? parentBranch : await deps.defaultBase(ws.root));
    const workerId = `wk_${tag}`;
    const out = await deps.cloud({ ws, parentPaneId: c.paneId, workerId, title: args.title, branch, base, repo, brief: `${args.brief}${cloudWorkerFooter(parentName, base)}` });
    return { workerId, paneId: out.paneId, tabId: out.tabId, parentPaneId: c.paneId, branch, base, runner: 'cloud', box: out.box, warning: out.warning };
  }

  const base = args.base ?? parentBranch ?? (await deps.currentBranch(c.orchestrator.session?.path || ws.root)) ?? (await deps.defaultBase(ws.root));
  const out = await deps.local({ ws, parentPaneId: c.paneId, parentName, title: args.title, branch, base, brief: `${args.brief}${localWorkerFooter(parentName, base)}` });
  return { ...out, parentPaneId: c.paneId, branch, base, runner: 'local' };
}

/** What a local Worker's brief ends with. */
export const localWorkerFooter = (parent: string, base: string) =>
  [
    '',
    '',
    '---',
    `You are a Worker in Shephrd, spawned by the Project agent "${parent}" into your own worktree on your own branch (cut from \`${base}\`). Work only on this branch; never push to main.`,
    `Deliver through GitHub: commit, \`git push -u origin HEAD\`, and open the PR with \`gh pr create --base ${base}\`.`,
    'Report progress with the shephrd MCP tool `report_to_workspace` (it is posted on your Project) when you start, when you are blocked, and when your PR is open. You cannot spawn Workers yourself.',
  ].join('\n');

/** A local Worker: a trusted herdr worktree workspace, stamped, with the configured `worker` harness started and the brief delivered. */
async function spawnLocalWorker(input: Parameters<WorkerDeps['local']>[0]): Promise<{ workerId: string; paneId: string; tabId: string }> {
  const wt = await createWorkerWorktree({ workspaceId: input.ws.id, root: input.ws.root!, repoName: input.ws.name, branch: input.branch, base: input.base, label: input.title.slice(0, 48) });
  // Same launch path as a Session: pre-trust the worktree, non-interactive permission mode, and the brief through the
  // harness's own prompt mechanism where it has one (`firstMessageArgs`; OpenCode falls back to a typed brief).
  let launch: string[] | null = null;
  const kind = readHarnessSettings().worker;
  try {
    await stampPane(wt.paneId, { [FLEET_PARENT_TOKEN]: input.parentPaneId, [FLEET_ROLE_TOKEN]: 'task' });
    try {
      launch = firstMessageArgs(kind, writePromptFile(`worker-${wt.workerId.replace(/:/g, '-')}`, input.brief));
    } catch {
      launch = null;
    }
    trustWorktreeFolder(kind, wt.path);
    await startWhenShellReady(wt.paneId, kind, freeAgentName(kind, await getSnapshot()), [
      ...launchArgs(kind, input.ws.id, { cwd: wt.path, paneId: wt.paneId }),
      ...unattendedArgs(kind),
      ...(launch ?? []),
    ]);
  } catch (err) {
    // Leave nothing half-made: the new worktree (and its workspace) goes.
    await wt.remove().catch(() => {});
    throw err;
  }
  if (!launch) deliverWhenReady(wt.paneId, input.brief);
  return { workerId: wt.workerId, paneId: wt.paneId, tabId: wt.tabId };
}

const realDeps: WorkerDeps = {
  cloud: (input) => startCloudWorker(input),
  local: spawnLocalWorker,
  repo: originRepo,
  defaultBase: originDefault,
  onOrigin: (root, branch) =>
    run('git', ['-C', root, 'ls-remote', '--exit-code', '--heads', 'origin', branch], { timeout: 15_000 }).then(
      () => true,
      () => false,
    ),
  currentBranch: (dir) =>
    run('git', ['-C', dir, 'rev-parse', '--abbrev-ref', 'HEAD'], { timeout: 5000 }).then(
      (r) => (r.stdout.trim() && r.stdout.trim() !== 'HEAD' ? r.stdout.trim() : null),
      () => null,
    ),
  id: () => randomUUID().replace(/-/g, '').slice(0, 8),
};
