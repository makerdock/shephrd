import { execFile } from 'node:child_process';
import { mkdir } from 'node:fs/promises';
import path from 'node:path';
import { oneWorktreeAdd } from '../worktrees/git.ts';
import { promisify } from 'node:util';
import { closeTab, createTab, createWorktree, removeWorktree } from '../herdr/client.ts';
import { repoFolder, worktreeDir } from '../workspace-agent/sessions.ts';
import { isLinkedWorktree } from './auto-start.ts';

const exec = promisify(execFile);
/** `exec`, with every `git worktree add` waiting its turn (worktrees/git.ts). */
const run = (cmd: string, args: string[], opts: { timeout?: number } = {}) => {
  const go = () => exec(cmd, args, { ...opts, encoding: 'utf8' });
  return args.includes('worktree') && args.includes('add') ? oneWorktreeAdd(go) : go();
};

/** A Worker's checkout and where it runs; `remove` undoes both (the failure path of a spawn). */
export interface WorkerWorktree {
  /** The herdr workspace the Worker's pane is in: its own (herdr worktree) or the Project's Workspace (a tab). */
  workspaceId: string;
  path: string;
  paneId: string;
  tabId: string;
  /** The Worker's id in the hierarchy: its own workspace id, or its tab id when it is a tab. */
  workerId: string;
  remove(): Promise<void>;
}

/**
 * The Worker's worktree. Normally herdr's `worktree.create` (its own herdr workspace). herdr refuses that when the
 * Workspace's folder is itself a linked git worktree ("New and open worktree actions start from the repo parent
 * workspace", `linked_worktree_source`) and no herdr workspace exists for the parent repo. Then it is made the way a
 * Session's is (`spawnSession`): `git worktree add` under `<dataDir>/worktrees/<repo>/<branch>` from the main repo, opened
 * as a tab in the same herdr workspace — which keeps it the Project's Worker (the caller stamps `fleet_parent`), and
 * closing the tab plus `git worktree remove` is its cleanup (the worktree sweep reaps what is left).
 */
export async function createWorkerWorktree(opts: { workspaceId: string; root: string; repoName: string; branch: string; base: string; label: string }): Promise<WorkerWorktree> {
  if (!(await isLinkedWorktree(opts.root))) {
    const wt = await createWorktree({ workspaceId: opts.workspaceId, branch: opts.branch, base: opts.base, label: opts.label });
    return { workspaceId: wt.workspaceId, path: wt.path, paneId: wt.paneId, tabId: wt.tabId, workerId: wt.workspaceId, remove: () => removeWorktree(wt.workspaceId, true) };
  }
  const dir = worktreeDir(await repoFolder(opts.root, opts.repoName), opts.branch);
  await mkdir(path.dirname(dir), { recursive: true });
  await run('git', ['-C', opts.root, 'worktree', 'add', '-b', opts.branch, dir, await startPoint(opts.root, opts.base)], { timeout: 60_000 });
  const undo = async (tabId?: string) => {
    if (tabId) await closeTab(tabId).catch(() => {});
    await run('git', ['-C', opts.root, 'worktree', 'remove', '--force', dir]).catch(() => {});
    await run('git', ['-C', opts.root, 'branch', '-D', opts.branch]).catch(() => {});
  };
  try {
    const tab = await createTab(opts.workspaceId, dir, opts.label);
    return { workspaceId: opts.workspaceId, path: dir, paneId: tab.paneId, tabId: tab.tabId, workerId: tab.tabId, remove: () => undo(tab.tabId) };
  } catch (err) {
    await undo();
    throw err;
  }
}

/** `base` as a local branch, else `origin/<base>`, else as given (a sha or tag; git reports it if wrong). */
async function startPoint(root: string, base: string): Promise<string> {
  for (const ref of [base, `origin/${base}`]) {
    try {
      await run('git', ['-C', root, 'rev-parse', '--verify', '--quiet', `${ref}^{commit}`], { timeout: 5000 });
      return ref;
    } catch {
      // try the next
    }
  }
  return base;
}
