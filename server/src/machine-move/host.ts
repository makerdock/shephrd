import os from 'node:os';
import path from 'node:path';
import type { Orchestrator, RequestRecord } from '@shephrd/shared';
import { artifactsDir } from '../artifacts/store.ts';
import { config } from '../config.ts';
import type { Fleet } from '../fleet.ts';
import { Gh } from '../github/gh.ts';
import { fleetHost } from '../github/routes.ts';
import { closeTab, createTab, getSnapshot, promptAgent, stampPane } from '../herdr/client.ts';
import { PARENT_TOKEN } from '../herdr/model.ts';
import { trustWorktreeFolder, writePromptFile, firstMessageArgs } from '../hierarchy/harness.ts';
import { which } from '../pa/acpx.ts';
import { editPlaybook, readPlaybookView } from '../playbook/store.ts';
import { serverIdentity } from '../server-info.ts';
import { archiveItem } from '../store/list-items.ts';
import { db } from '../store/db.ts';
import { getPlan } from '../store/plans.ts';
import { freeAgentName } from '../tabs/new-tab.ts';
import { uploadDir } from '../uploads/uploads.ts';
import { getRequest } from '../workspace-agent/ledger.ts';
import { startWhenShellReady } from '../workspace-agent/sessions.ts';
import { assistArgs } from './assist.ts';
import { checkoutOf } from './checkout.ts';
import { readStorage } from './disk.ts';
import type { ExportHost } from './exports.ts';
import { repoOf, type OpenWorkspace } from './inventory.ts';
import type { JobHost } from './jobs.ts';
import type { LiveSession, Places } from './records.ts';

/** The running server as the two halves of a move use it. Tests build their own. */

/** As `workspace-agent/sessions.ts` names a repo's worktrees folder. */
const slugify = (s: string) => s.toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '').slice(0, 40) || 'task';

export const placesOf = (root: string | null): Places => ({ root, worktrees: root ? path.join(config.dataDir, 'worktrees', slugify(path.basename(root))) : null, home: os.homedir() });

export const openWorkspaces = (fleet: Fleet): OpenWorkspace[] => fleet.state.workspaces.map((w) => ({ id: w.id, name: w.name, root: w.root }));

function liveSession(o: Orchestrator, root: string | null): LiveSession & { paneId: string } {
  const lead = o.agents[0];
  return {
    orchestratorId: o.id, name: o.name, agentKind: lead?.kind ?? 'claude', cwd: o.session?.path ?? lead?.cwd ?? root ?? '', branch: o.session?.branch ?? null,
    isWorktree: !!o.session && o.session.path !== root, requestId: o.session?.requestId ?? null, kind: o.session?.kind ?? null, paneId: o.leadPaneId,
  };
}

/** Answered decisions of one Session, newest last: on its request, asked in it, or about it. */
function answered(s: LiveSession): { question: string; answer: string }[] {
  const rows = db.prepare(`SELECT json FROM requests WHERE workspace_id = ? AND json LIKE '%"chat":{%' ORDER BY updated_at DESC`).all(s.orchestratorId.split(':')[0]!) as { json: string }[];
  return rows.flatMap((r) => {
    const req = JSON.parse(r.json) as RequestRecord;
    const c = req.chat;
    const its = req.id === s.requestId || c?.anchor.orchestratorId === s.orchestratorId || req.sessions.some((x) => x.orchestratorId === s.orchestratorId) || c?.refs.some((x) => x.kind === 'session' && x.id === s.orchestratorId);
    return its && c?.kind === 'decision' && c.chosen ? [{ question: String(c.question ?? '').slice(0, 300), answer: String(c.chosen).slice(0, 300) }] : [];
  }).slice(0, 20).reverse();
}

export function exportHost(fleet: Fleet): ExportHost {
  return {
    dataDir: config.dataDir,
    server: () => ({ id: serverIdentity().id, name: serverIdentity().name }),
    open: () => openWorkspaces(fleet),
    placesOf,
    identity: repoOf,
    live: (id) => {
      const ws = fleet.state.workspaces.find((w) => w.id === id);
      return (ws?.orchestrators ?? []).filter((o) => o.level === 'project' && !o.session?.cloud).map((o) => liveSession(o, ws!.root));
    },
    busy: (id) => {
      const ws = fleet.state.workspaces.find((w) => w.id === id);
      const at = (s: string) => s === 'working' || s === 'blocked';
      const names = (ws?.orchestrators ?? []).filter((o) => o.agents.some((a) => at(a.status)) || o.spawned.some((w) => at(w.status))).map((o) => o.name);
      // The headless Workspace agent has no tab.
      const own = fleet.workspaceAgentState?.(id)?.status;
      return own === 'working' ? [...names, 'the Workspace agent'] : names;
    },
    handoff: async (s) => {
      const paneId = (s as LiveSession & { paneId?: string }).paneId;
      const request = s.requestId ? getRequest(s.requestId) : null;
      return { name: s.name, plan: getPlan(s.orchestratorId), request, content: paneId ? await fleet.content(paneId).catch(() => null) : null, decisions: answered(s) };
    },
    playbookOverride: (id) => readPlaybookView(id).workspace,
    artifactsDir,
    uploadsDir: (id) => uploadDir(id),
    archive: (id, orchestrators) => {
      // Only what the manifest moved: a Project started here after the scan stays listed.
      for (const o of new Set(orchestrators)) archiveItem(o, id);
      fleet.refreshNow?.();
    },
    freeBytes: async (dir) => (await readStorage([dir])).freeBytes,
  };
}

export function jobHost(fleet: Fleet): JobHost {
  const github = fleetHost(fleet);
  const gh = new Gh();
  return {
    dataDir: config.dataDir,
    server: () => ({ id: serverIdentity().id, name: serverIdentity().name }),
    placesOf,
    storage: () => readStorage([config.dataDir, github.codeDirSetting()]),
    artifactsDir,
    uploadsDir: (id) => uploadDir(id),
    addPlaybook: (id, text) => {
      if (readPlaybookView(id).workspace?.trim()) return false;
      editPlaybook({ scope: 'workspace', workspaceId: id, op: 'replace', text, reason: 'Moved from another machine', by: 'user' });
      return true;
    },
    checkout: (repo, o) =>
      checkoutOf({
        candidates: () => [...github.open().flatMap((w) => (w.root ? [w.root] : [])), ...github.known().map((k) => k.root)],
        identity: repoOf,
        codeDir: github.codeDir,
        login: async () => (await gh.owners()).status,
        machine: () => serverIdentity().name,
        url: (name) => gh.cloneUrl(name),
        gh: () => which('gh'),
      }, repo, o),
    // `checkout` picked this folder, and the records are restored into it: never swap in a Workspace on another folder.
    openWorkspace: (root) => github.openWorkspace(root, { allowDuplicateRepo: true }),
    startAssist: which('claude') ? (o) => startAssist(o) : null,
    promptAssist: async (paneId, text) => void (await promptAgent(paneId, text)),
    assistStatus: (paneId) => {
      const status = fleet.herdrAgent(paneId)?.agent_status;
      return status === undefined ? null : status === 'working' || status === 'blocked' ? 'working' : 'idle';
    },
  };
}

async function startAssist(o: { jobId: string; root: string; workspaceId: string; brief: string }): Promise<string> {
  const tab = await createTab(o.workspaceId, o.root, 'Fix a move');
  try {
    await stampPane(tab.paneId, { [PARENT_TOKEN]: o.workspaceId });
    // The brief has a folder of its own: restricted mode reads nothing else outside the checkout.
    const dir = path.join(config.dataDir, 'migration-assist', o.jobId);
    const file = writePromptFile('brief', o.brief, dir);
    const first = firstMessageArgs('claude', file)!;
    const settings = assistArgs(dir, path.dirname(file));
    trustWorktreeFolder('claude', o.root);
    await startWhenShellReady(tab.paneId, 'claude', freeAgentName('claude', await getSnapshot()), [...settings, ...first]);
    return tab.paneId;
  } catch (err) {
    await closeTab(tab.tabId).catch(() => {});
    throw err;
  }
}
