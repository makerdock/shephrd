import type { FleetState } from '@shephrd/shared';
import { hasParentStamp, ideasWorkspaceIds } from './herdr/model.ts';
import type { HerdrSnapshot } from './herdr/types.ts';

/**
 * The coverage audit: does the model the app renders account for every agent herdr is running? It walks the raw
 * snapshot, not the model, so a mapping bug shows up as a `missing` entry instead of silently hiding an agent.
 *
 * Each herdr agent must end up in exactly one place:
 * - unstamped, in a primary workspace → an Orchestrator's `agents`;
 * - stamped, parent pane alive → that Orchestrator's `spawned` (a Worker);
 * - anything else is reported with why: a stamped agent whose parent is gone, or an unstamped agent in a worktree
 *   workspace. Those are only counted (`Workspace.unattributed`), so the app can't open them.
 *
 * The hidden `Ideas` herdr workspace (idea planning agents, ideas/agent.ts) is deliberately not a Workspace: it and its
 * agents are left out of both sides (`ideas` counts them).
 */

export interface AuditMissing {
  paneId: string;
  workspaceId: string;
  tabId: string;
  kind: string;
  reason: 'not-in-model' | 'parent-gone' | 'unattributed-worktree' | 'workspace-missing';
}

/**
 * Whether a shown agent's conversation can be read. `pending`: a Claude/OpenCode session with nothing written yet (Claude
 * Code creates its JSONL on the first message), fine while the agent is idle. `missing`: it should be readable and isn't
 * (no session id from herdr, or still no file while the agent is working). `terminal`: a harness without transcripts.
 */
export type TranscriptState = 'ok' | 'pending' | 'missing' | 'terminal';

export interface Audit {
  ok: boolean;
  checkedAt: number;
  herdr: { workspaces: number; tabs: number; agents: number };
  /** Agents in the hidden `Ideas` workspace: idea planning agents, shown on the Ideas page, not as a Workspace. */
  ideas?: { workspaces: number; agents: number };
  shown: { workspaces: number; orchestrators: number; agents: number; workers: number };
  missing: AuditMissing[];
  notes: string[];
  /** Per shown agent (members and Workers), by pane id. */
  transcripts: Record<string, TranscriptState>;
}

export function audit(snap: HerdrSnapshot | null, state: FleetState, transcriptOf: (paneId: string) => TranscriptState): Audit {
  const now = Date.now();
  if (!snap) {
    return {
      ok: false,
      checkedAt: now,
      herdr: { workspaces: 0, tabs: 0, agents: 0 },
      shown: { workspaces: 0, orchestrators: 0, agents: 0, workers: 0 },
      missing: [],
      transcripts: {},
      notes: [state.herdrConnected ? 'No herdr snapshot read yet.' : 'herdr is not connected.'],
    };
  }
  const paneById = new Map(snap.panes.map((p) => [p.pane_id, p]));
  const ideas = ideasWorkspaceIds(snap);
  const wsById = new Map(snap.workspaces.map((w) => [w.workspace_id, w]));
  const shownWs = new Set(state.workspaces.map((w) => w.id));
  const orchestrators = state.workspaces.flatMap((w) => w.orchestrators);
  const memberPanes = new Set(orchestrators.flatMap((o) => o.agents.map((a) => a.paneId)));
  const workerPanes = new Set(orchestrators.flatMap((o) => o.spawned.map((s) => s.paneId)));
  const missing: AuditMissing[] = [];
  const notes: string[] = [];

  for (const ws of snap.workspaces) {
    if (!ws.worktree?.is_linked_worktree && !shownWs.has(ws.workspace_id) && !ideas.has(ws.workspace_id)) {
      notes.push(`Workspace ${ws.workspace_id} “${ws.label}” is a primary workspace but isn't shown.`);
    }
  }

  for (const a of snap.agents) {
    const base = { paneId: a.pane_id, workspaceId: a.workspace_id, tabId: a.tab_id, kind: a.agent };
    if (memberPanes.has(a.pane_id) || workerPanes.has(a.pane_id) || ideas.has(a.workspace_id)) continue;
    const ws = wsById.get(a.workspace_id);
    if (hasParentStamp(a, paneById.get(a.pane_id))) missing.push({ ...base, reason: 'parent-gone' });
    else if (ws?.worktree?.is_linked_worktree) missing.push({ ...base, reason: 'unattributed-worktree' });
    else if (!shownWs.has(a.workspace_id)) missing.push({ ...base, reason: 'workspace-missing' });
    else missing.push({ ...base, reason: 'not-in-model' });
  }

  // An agent whose conversation should be readable and isn't is shown as its terminal: a gap, and it fails the audit.
  const transcripts: Record<string, TranscriptState> = {};
  for (const o of orchestrators) {
    for (const p of [...o.agents.map((a) => a.paneId), ...o.spawned.map((w) => w.paneId)]) {
      const t = transcriptOf(p);
      transcripts[p] = t;
      if (t === 'missing') notes.push(`${p} in “${o.name}”: its transcript should be readable but isn't; shown as its terminal.`);
    }
  }

  const shownAgents = memberPanes.size;
  // Only a real mapping bug fails the audit. Gone parents and unstamped worktree agents are the fleet's state, not ours.
  const ok =
    missing.every((m) => m.reason === 'parent-gone' || m.reason === 'unattributed-worktree') &&
    !notes.some((n) => n.includes("isn't shown")) &&
    !Object.values(transcripts).includes('missing');
  return {
    ok,
    checkedAt: now,
    herdr: { workspaces: snap.workspaces.length, tabs: snap.tabs.length, agents: snap.agents.length },
    ideas: { workspaces: ideas.size, agents: snap.agents.filter((a) => ideas.has(a.workspace_id)).length },
    shown: { workspaces: state.workspaces.length, orchestrators: orchestrators.length, agents: shownAgents, workers: workerPanes.size },
    missing,
    notes,
    transcripts,
  };
}

/**
 * The action audit: one row per write the Supervisor's tools make (supervisor/tools-write.ts), who did what to which
 * target and what came of it. Kept apart from the coverage `audit()` above, which stays pure; the table is made on first use.
 */
export interface ActionAuditRow {
  id: number;
  at: number;
  who: 'supervisor' | 'prodwatch' | 'updater';
  /** The tool: `create_workspace`, `message_workspace_agent`, `update_playbook`. */
  what: string;
  /** What it acted on: a Workspace id, a root, `owner/repo`. */
  target: string;
  /** `ok`, `refused` (mode, checks, the user said no) or `error`, then why. */
  outcome: 'ok' | 'refused' | 'error';
  detail: string;
}

let auditTable = false;
async function actionDb() {
  const { db } = await import('./store/db.ts');
  if (!auditTable) {
    db.exec(`CREATE TABLE IF NOT EXISTS action_audit (id INTEGER PRIMARY KEY AUTOINCREMENT, at INTEGER NOT NULL, who TEXT NOT NULL, what TEXT NOT NULL, target TEXT NOT NULL, outcome TEXT NOT NULL, detail TEXT NOT NULL)`);
    auditTable = true;
  }
  return db;
}

export async function recordAction(row: Omit<ActionAuditRow, 'id' | 'at'>, at = Date.now()): Promise<void> {
  (await actionDb()).prepare(`INSERT INTO action_audit (at, who, what, target, outcome, detail) VALUES (?, ?, ?, ?, ?, ?)`).run(at, row.who, row.what, row.target.slice(0, 500), row.outcome, row.detail.slice(0, 1000));
}

export async function listActions(limit = 100): Promise<ActionAuditRow[]> {
  return (await actionDb()).prepare(`SELECT * FROM action_audit ORDER BY id DESC LIMIT ?`).all(limit) as unknown as ActionAuditRow[];
}
