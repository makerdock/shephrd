import { execFile } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { promisify } from 'node:util';
import type { TabAgentKind, Workspace } from '@shephrd/shared';
import type { Fleet } from '../fleet.ts';
import { startWorkspaceAgent } from './workspace-agent.ts';
import { ideasHome } from '../ideas/home.ts';
import { readHarnessSettings } from '../settings.ts';

/**
 * Auto-start: every new herdr workspace on a primary checkout gets its Workspace agent the moment it is added. The herdr
 * plugin's `workspace.created` hook calls `POST /api/hooks/workspace-created`, which lands here.
 *
 * It must never fire for the worktree workspaces fleet-dispatch opens for each task (one supervisor per Worker would be
 * chaos), and herdr may not have filled in `worktree.is_linked_worktree` yet when the event fires. So the root is also
 * checked with git itself: a linked worktree's `--git-dir` differs from its `--git-common-dir`.
 *
 * Skipped, with the reason returned: a workspace that is a linked worktree, has no root, sits at the home directory or
 * `/`, already has a Workspace agent, or is already being started. `SHEPHRD_AUTO_WORKSPACE_AGENT=0` turns it off.
 * Also Shephrd's hidden `Ideas` workspace (ideas/agent.ts), or any workspace on the ideas folder: ideas have no
 * Workspace agent.
 */

const run = promisify(execFile);
const inflight = new Set<string>();
const SETTLE_MS = 2500;
const TRIES = 4;

export type AutoStartResult = { started: true; tabId: string; paneId: string } | { started: false; reason: string };

export function autoStartEnabled(): boolean {
  return process.env.SHEPHRD_AUTO_WORKSPACE_AGENT !== '0';
}

/** True when `root` is a linked git worktree (not the primary checkout). False for the primary checkout or no git. */
export async function isLinkedWorktree(root: string): Promise<boolean> {
  try {
    const { stdout } = await run('git', ['-C', root, 'rev-parse', '--path-format=absolute', '--git-dir', '--git-common-dir'], { timeout: 5000 });
    const [gitDir, commonDir] = stdout.trim().split('\n').map((p) => path.resolve(p.trim()));
    return !!gitDir && !!commonDir && gitDir !== commonDir;
  } catch {
    return false;
  }
}

export async function autoStartWorkspaceAgent(fleet: Fleet, workspaceId: string, kind: TabAgentKind = readHarnessSettings().orchestrator): Promise<AutoStartResult> {
  if (!autoStartEnabled()) return { started: false, reason: 'auto-start is off (SHEPHRD_AUTO_WORKSPACE_AGENT=0)' };
  if (inflight.has(workspaceId)) return { started: false, reason: 'already starting' };
  inflight.add(workspaceId);
  try {
    // herdr fills in the workspace (its root, its worktree info) just after the event: let it settle, then look.
    let ws: Workspace | undefined;
    for (let i = 0; i < TRIES && !ws?.root; i++) {
      await new Promise((r) => setTimeout(r, SETTLE_MS));
      await fleet.sync().catch(() => {});
      ws = fleet.state.workspaces.find((w) => w.id === workspaceId);
      const raw = fleet.snapshot?.workspaces.find((w) => w.workspace_id === workspaceId);
      if (!raw) return { started: false, reason: 'workspace is gone' };
      if (raw.worktree?.is_linked_worktree) return { started: false, reason: 'a linked worktree (a fleet task), not a primary checkout' };
      if (fleet.ideasWorkspaceIds.has(workspaceId)) return { started: false, reason: 'the Ideas workspace' };
    }
    if (!ws) return { started: false, reason: 'not a primary Workspace' };
    if (!ws.root) return { started: false, reason: 'no folder' };
    const root = path.resolve(ws.root);
    if (root === path.resolve(os.homedir()) || root === '/') return { started: false, reason: `its folder is ${root}` };
    if (isIdeasFolder(root)) return { started: false, reason: 'the ideas folder (ideas have no Workspace agent)' };
    if (await isLinkedWorktree(root)) return { started: false, reason: 'a linked worktree (a fleet task), not a primary checkout' };
    if (ws.workspaceAgentId || ws.workspaceAgent.sessionId) return { started: false, reason: 'it already has a Workspace agent' };
    // The Workspace agent runs headless in this server (workspace-agent/agent.ts); the legacy tab is used only when the
    // server runs without it.
    if (fleet.startWorkspaceAgent) {
      fleet.startWorkspaceAgent(ws.id);
      console.log(`[auto-start] Workspace agent started for ${ws.name} (${ws.id})`);
      return { started: true, tabId: '', paneId: '' };
    }
    const res = await startWorkspaceAgent(ws, kind);
    console.log(`[auto-start] Workspace agent (tab) started for ${ws.name} (${ws.id}) in ${res.tabId}`);
    return { started: true, ...res };
  } finally {
    inflight.delete(workspaceId);
  }
}

/** `root` is the ideas folder itself (where the `Ideas` workspace is rooted). */
function isIdeasFolder(root: string): boolean {
  try {
    const dir = ideasHome.dir();
    return !!dir && (dir === root || fs.realpathSync(root) === dir);
  } catch {
    return false;
  }
}
