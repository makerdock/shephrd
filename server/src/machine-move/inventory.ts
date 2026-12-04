import fs from 'node:fs';
import path from 'node:path';
import type { MigrationInventory, MigrationInventoryProject, MigrationTable, RepoIdentity } from '@shephrd/shared';
import { db } from '../store/db.ts';
import { git } from '../workspaces/sync.ts';
import { repoIdentity } from './identity.ts';
import { exportRecords, type Places } from './records.ts';

/**
 * Every Workspace this server holds records for, open or not. The tables are read in full: a Workspace that is no longer
 * open in herdr only exists as rows, and "select all, archived too" has to include it.
 */

export interface OpenWorkspace {
  id: string;
  name: string;
  root: string | null;
}

const ROWS_OF = ['requests', 'plans', 'list_items', 'closed_sessions', 'memory_meta', 'artifacts', 'reminders', 'meetings', 'feedback_reports', 'workspace_agents'];

/** Workspace ids named by any table, with the checkout its Workspace agent last ran in. `''` is the global memory. */
function storedWorkspaces(): Map<string, string | null> {
  const out = new Map<string, string | null>();
  const has = (t: string) => !!db.prepare(`SELECT 1 FROM sqlite_master WHERE name = ?`).get(t);
  for (const t of ROWS_OF) {
    if (!has(t)) continue;
    for (const r of db.prepare(`SELECT DISTINCT workspace_id AS id FROM ${t}`).all() as { id: string }[]) if (r.id && r.id !== 'ideas' && r.id !== 'system') out.set(r.id, out.get(r.id) ?? null);
  }
  if (has('workspace_agents')) for (const r of db.prepare(`SELECT workspace_id AS id, root FROM workspace_agents`).all() as { id: string; root: string }[]) out.set(r.id, r.root);
  return out;
}

/** The folder of a Workspace that isn't open: where its agent last ran. Undefined when nothing here knows the Workspace. */
export const storedRoot = (workspaceId: string): string | null | undefined => storedWorkspaces().get(workspaceId);

export async function repoOf(root: string | null): Promise<RepoIdentity | null> {
  if (!root || !fs.existsSync(root)) return null;
  const remote = await git(root, ['remote', 'get-url', 'origin']);
  return remote.ok ? repoIdentity(remote.out) : null;
}

export async function inventory(open: OpenWorkspace[], placesOf: (root: string | null) => Places, now = Date.now()): Promise<MigrationInventory> {
  const stored = storedWorkspaces();
  const ids = new Map(open.map((w) => [w.id, w] as const));
  const projects: MigrationInventoryProject[] = [];
  for (const id of new Set([...ids.keys(), ...stored.keys()])) {
    const ws = ids.get(id);
    const root = ws?.root ?? stored.get(id) ?? null;
    const repo = await repoOf(root);
    const blockers: string[] = [];
    if (!root) blockers.push('Shephrd doesn’t know which folder this was in.');
    else if (!fs.existsSync(root)) blockers.push(`Its folder is gone: ${root}`);
    else if (!repo) blockers.push('Its folder has no GitHub remote.');
    const out = exportRecords(id, placesOf(root), [], now);
    const rows = (t: MigrationTable) => out.records.find((r) => r.table === t)?.rows ?? [];
    projects.push({
      workspaceId: id,
      name: ws?.name ?? (root ? path.basename(root) : id),
      root,
      archived: !ws,
      repo,
      counts: Object.fromEntries(out.records.map((r) => [r.table, r.rows.length])),
      openOrchestrators: rows('list_items').filter((r) => r.archived_at === null).length,
      archivedItems: rows('list_items').filter((r) => r.archived_at !== null).length,
      pendingDecisions: rows('requests').filter((r) => pending(JSON.parse(String(r.json)))).length,
      exclusions: out.exclusions,
      blockers,
    });
  }
  return { at: now, projects };
}

/** A card still waiting on the user: an unanswered decision, or a delivery without a verdict. */
function pending(r: { status?: string; chat?: { kind?: string; chosen?: string | null } | null; delivery?: unknown; decision?: unknown }): boolean {
  if (r.status === 'done' || r.status === 'cancelled') return false;
  return (r.chat?.kind === 'decision' && !r.chat.chosen) || (!!r.delivery && !r.decision);
}
