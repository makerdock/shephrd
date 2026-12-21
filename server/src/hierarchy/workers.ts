import { execFile } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { promisify } from 'node:util';
import { LOCAL_REASONS, isLocalReason } from '@shephrd/shared';
import type { RunnerChosenBy, SessionRunner, SpawnWorkerResult, TabAgentKind, Workspace } from '@shephrd/shared';
import { deliverWhenReady, getSnapshot, stampPane } from '../herdr/client.ts';
import { type CloudSpawned, type CloudWorkerInput, FLEET_PARENT_TOKEN, FLEET_ROLE_TOKEN, cloud, cloudWorkerFooter, startCloudWorker } from '../cloud/session.ts';
import { originDefault, originRepo } from '../cloud/repo.ts';
import { readInstaboxPrefs } from '../cloud/prefs.ts';
import { CloudError } from '../cloud/lifecycle.ts';
import { linuxSimFooter } from '../cloud/linuxsim.ts';
import { nomacFooter, nomacSecret, nomacSignedIn, syncNomacSecret } from '../cloud/nomac.ts';
import { capacityFallback } from '../cloud/default-runner.ts';
import { chooseWorkerRunner, macVerdict, mentionsApple, needsMacRefusal } from '../cloud/worker-runner.ts';
import { RUNNER_BY_TOKEN, RUNNER_NOTE_TOKEN, TODO_TOKEN } from '../herdr/model.ts';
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
 * Where it runs is `cloud/worker-runner.ts`'s call, whatever the Project's own runner: a box when Instabox is on and the
 * repo can run in one, else (or when the caps or the start refuse) here, with the reason stamped on the pane as
 * `shephrd_runner_note` and shown in the Session tab. `runner: 'local'` forces this machine; `runner: 'cloud'` errors
 * instead of falling back. Every box gets NoMac when this machine has its key (`cloud/nomac.ts`); Swift work stays local only without one.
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
  /** `local` forces this Worker onto this machine; `cloud` forces a box (an error, not a fallback, when it can't). Default: a box when Instabox allows. */
  runner?: SessionRunner;
  /** The plan todo it works on (its id in `report_plan`): stamped on the Worker's pane, so the todo shows it live. */
  todoId?: string;
  /** `true`: it builds, tests or runs Swift/Xcode work, so it needs NoMac; `false`: it doesn't. Unset: judged from the title and brief (`appleWork`). */
  needsMac?: boolean;
  /** Why `runner: local` is allowed (`LOCAL_REASONS`); without one it goes to Instabox. */
  localReason?: string;
}

const MAX_TITLE = 80;
const MAX_BRIEF = 20_000;
const TODO_ID_RE = /^[A-Za-z0-9._-]{1,64}$/;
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
  if (b.runner !== undefined && b.runner !== null && b.runner !== 'local' && b.runner !== 'cloud') throw new ScopeError(400, "runner: 'local' or 'cloud'");
  const todoId = b.todoId === undefined || b.todoId === null || b.todoId === '' ? undefined : b.todoId;
  if (todoId !== undefined && (typeof todoId !== 'string' || !TODO_ID_RE.test(todoId))) throw new ScopeError(400, 'todoId: the todo id from report_plan (letters, digits, . _ -; at most 64)');
  if (b.needsMac !== undefined && b.needsMac !== null && typeof b.needsMac !== 'boolean') throw new ScopeError(400, 'needsMac: true or false');
  if (b.localReason !== undefined && b.localReason !== null && !isLocalReason(b.localReason)) throw new ScopeError(400, `localReason: one of ${LOCAL_REASONS.join(', ')}`);
  const refusal = needsMacRefusal(b.needsMac === true ? true : undefined, b.title, b.brief);
  if (refusal) throw new ScopeError(422, refusal);
  return { title: b.title.trim().replace(/\s+/g, ' ').slice(0, MAX_TITLE), brief: b.brief.trim(), branch, base: branchArg(b.base, 'base'), ...(b.runner ? { runner: b.runner as SessionRunner } : {}), ...(b.localReason ? { localReason: b.localReason as string } : {}), ...(todoId ? { todoId } : {}), ...(typeof b.needsMac === 'boolean' ? { needsMac: b.needsMac } : {}) };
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
  local(input: { ws: Workspace; parentPaneId: string; parentName: string; title: string; branch: string; base: string; brief: string; note?: string | null; chosenBy?: RunnerChosenBy; todoId?: string }): Promise<{ workerId: string; paneId: string; tabId: string }>;
  repo(root: string): Promise<string | null>;
  defaultBase(root: string): Promise<string>;
  /** Whether `origin` has this branch (a box can only cut from what is pushed). */
  onOrigin(root: string, branch: string): Promise<boolean>;
  /** The branch checked out at `dir`, for a local Project that isn't a Session. */
  currentBranch(dir: string): Promise<string | null>;
  id(): string;
  /** Settings → Instabox is on. */
  instaboxOn(): boolean;
  /** The harness a local Worker would run on (the `worker` setting). */
  workerHarness(): TabAgentKind;
  /** Boxes get NoMac: its key is saved as an Instabox Secret (or one was added by hand), so a box can run Swift work. */
  nomacInBoxes(): boolean | Promise<boolean>;
}

/** Where `spawnWorker` will put this Worker (before it starts), so the route knows whether the load guard applies. */
export async function placeWorker(c: Caller, args: WorkerArgs, deps: WorkerDeps = realDeps) {
  const ws = c.workspace;
  // The Project's own brief, before any footer: only a build, test or simulator run (or a Swift edit) needs NoMac.
  const mac = macVerdict(args.needsMac, args.title, args.brief);
  return chooseWorkerRunner({
    runner: args.runner,
    localReason: args.localReason,
    enabled: deps.instaboxOn(),
    repo: ws.root ? await deps.repo(ws.root) : null,
    harness: deps.workerHarness(),
    apple: mac.apple,
    appleEvidence: mac.evidence,
    nomacInBoxes: mac.apple ? await deps.nomacInBoxes() : false,
  });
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

  const place = await placeWorker(c, args, deps);
  const mac = macVerdict(args.needsMac, args.title, args.brief);
  let note = place.note;
  let chosenBy = place.chosenBy;
  if (place.runner === 'cloud') {
    const repo = (await deps.repo(ws.root))!;
    const pushed = parentBranch ? await deps.onOrigin(ws.root, parentBranch) : false;
    const base = args.base ?? (pushed ? parentBranch! : await deps.defaultBase(ws.root));
    const workerId = `wk_${tag}`;
    // The box gets NoMac either way (lifecycle.ts); this only adds the how-to, also to a Worker that merely reads Swift.
    const nomac = (mac.apple || mentionsApple(args.brief)) && (await deps.nomacInBoxes());
    try {
      const out = await deps.cloud({ ws, parentPaneId: c.paneId, workerId, title: args.title, branch, base, repo, chosenBy, ...(args.todoId ? { todoId: args.todoId } : {}), needsMac: mac.apple, macEvidence: mac.evidence, macText: args.brief, brief: `${args.brief}${cloudWorkerFooter(parentName, base)}${nomac ? nomacFooter('box') : ''}` });
      // A local Project's unpushed branch can't be cut from in a box: say so, the Worker starts from the default branch.
      const unpushed = !args.base && parentBranch && !pushed && !c.orchestrator.session?.cloud ? `Your branch ${parentBranch} isn't on origin, so this Worker was cut from ${base}; push it and pass base to build on it.` : null;
      return { workerId, paneId: out.paneId, tabId: out.tabId, parentPaneId: c.paneId, branch, base, runner: 'cloud', box: out.box, warning: [out.warning, unpushed].filter(Boolean).join(' ') || null };
    } catch (err) {
      // Asked for a box explicitly: say what failed. Otherwise this machine takes it, and the Session tab shows why.
      if (args.runner === 'cloud' || !(err instanceof CloudError)) throw err;
      note = err.status === 429 ? `${capacityFallback().reason} (${err.message}); running on this machine` : `Instabox couldn't start a box (${err.message}); running on this machine`;
      chosenBy = 'server-fallback';
    }
  }

  const base = args.base ?? parentBranch ?? (await deps.currentBranch(c.orchestrator.session?.path || ws.root)) ?? (await deps.defaultBase(ws.root));
  const brief = `${args.brief}${localWorkerFooter(parentName, base)}${mac.apple || mentionsApple(args.brief) ? linuxSimFooter() + nomacFooter('local') : ''}`; // the Linux simulator first: it is the cheaper way to run the iPhone app
  const out = await deps.local({ ws, parentPaneId: c.paneId, parentName, title: args.title, branch, base, brief, note, chosenBy, ...(args.todoId ? { todoId: args.todoId } : {}) });
  return { ...out, parentPaneId: c.paneId, branch, base, runner: 'local', ...(note ? { note } : {}) };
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
    await stampPane(wt.paneId, { [FLEET_PARENT_TOKEN]: input.parentPaneId, [FLEET_ROLE_TOKEN]: 'task', ...(input.note ? { [RUNNER_NOTE_TOKEN]: input.note.slice(0, 300) } : {}), ...(input.chosenBy ? { [RUNNER_BY_TOKEN]: input.chosenBy } : {}), ...(input.todoId ? { [TODO_TOKEN]: input.todoId } : {}) });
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
  instaboxOn: () => readInstaboxPrefs().enabled,
  workerHarness: () => readHarnessSettings().worker,
  // Asks Instabox (the sync is cached; a failure is retried after 10 min), so Swift work lands in a box only when that box gets NoMac.
  nomacInBoxes: () => nomacSignedIn() && syncNomacSecret(cloud().boxes.provider, nomacSecret()).then((n) => n !== null),
};
