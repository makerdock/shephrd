import { execFile } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { existsSync } from 'node:fs';
import { promisify } from 'node:util';
import type { ChannelContent, ClosedSession } from '@shephrd/shared';
import type { Fleet } from '../fleet.ts';
import { createTab, getSnapshot, stampPane } from '../herdr/client.ts';
import { BRANCH_TOKEN, KIND_TOKEN, PARENT_TOKEN, REQUEST_TOKEN } from '../herdr/model.ts';
import { freeAgentName } from '../tabs/new-tab.ts';
import { db, parseJson } from '../store/db.ts';
import { getPlan } from '../store/plans.ts';
import { closedItem, listItemsIsNew } from '../store/list-items.ts';
import { startWithHandoff } from '../machine-move/handoff.ts';
import { getTracker } from '../transcripts/claude.ts';
import { OpencodeTracker, locateOpencodeSession } from '../transcripts/opencode.ts';
import { CodexTracker, locateCodexRollout } from '../transcripts/codex.ts';
import { DevinTracker, locateDevinSession } from '../transcripts/devin.ts';
import { getRequest, remember, saveRequest } from './ledger.ts';
import { withWorktrees } from '../worktrees/retire.ts';
import { acceptOwnWorktreeTrust, startWhenShellReady } from './sessions.ts';

/**
 * Closed Projects and Sessions, so closing is reversible. `closeSession` records one before it closes anything;
 * `reopenSession` brings it back: a new tab in the same herdr workspace at the same folder (re-adding the worktree
 * from its branch if it was removed), stamped as before, running the same agent conversation (`claude --resume <id>`,
 * `opencode --session <id>`). Kept in `shephrd.db`; a reopened one leaves the list.
 */

const run = promisify(execFile);

db.exec(`
  CREATE TABLE IF NOT EXISTS closed_sessions (
    id TEXT PRIMARY KEY,
    workspace_id TEXT NOT NULL,
    closed_at INTEGER NOT NULL,
    reopened_at INTEGER,
    json TEXT NOT NULL
  );
  CREATE INDEX IF NOT EXISTS closed_sessions_ws ON closed_sessions (workspace_id, closed_at);
`);
// The tab a closed one came back as: you reopened it on purpose, so it is never auto-closed again.
try {
  db.exec(`ALTER TABLE closed_sessions ADD COLUMN reopened_as TEXT`);
} catch {
  // Already there.
}

// Projects closed before the todo list existed were already out of sight ("Closed", collapsed): they start archived
// (archived when closed) rather than flooding the list as done items.
if (listItemsIsNew) {
  db.exec(`
    INSERT OR IGNORE INTO list_items (orchestrator_id, workspace_id, completed_at, archived_at)
    SELECT json_extract(json, '$.orchestratorId'), workspace_id, closed_at, closed_at FROM closed_sessions
    WHERE reopened_at IS NULL AND json_extract(json, '$.orchestratorId') IS NOT NULL
  `);
}

/**
 * Whether this tab is a reopened Project or Session (auto-close leaves those to you): reopened by `reopenSession`
 * (`reopened_as`), or running the agent conversation of a tab that was closed (`agentSessionId`), however it was
 * resumed (`claude --resume` typed by hand, say).
 */
export function wasReopened(tabId: string, agentSessionIds: (string | null | undefined)[] = []): boolean {
  if (db.prepare(`SELECT 1 FROM closed_sessions WHERE reopened_as = ?`).get(tabId)) return true;
  const ids = agentSessionIds.filter((x): x is string => !!x);
  if (!ids.length) return false;
  const q = ids.map(() => '?').join(',');
  return !!db.prepare(`SELECT 1 FROM closed_sessions WHERE json_extract(json, '$.agentSessionId') IN (${q}) AND COALESCE(json_extract(json, '$.orchestratorId'), '') != ? LIMIT 1`).get(...ids, tabId);
}

/**
 * Where a closed tab went: the tab it was reopened as, or its newest closed record if it wasn't reopened. Null for a
 * tab that was never closed. Needs-you cards follow it (`card-targets.ts`), so a card never names a tab that is gone.
 */
export function closedTab(tabId: string): { closedId: string; reopenedAs: string | null } | null {
  const row = db
    .prepare(`SELECT id, reopened_as FROM closed_sessions WHERE json_extract(json, '$.orchestratorId') = ? ORDER BY closed_at DESC LIMIT 1`)
    .get(tabId) as { id: string; reopened_as: string | null } | undefined;
  return row ? { closedId: row.id, reopenedAs: row.reopened_as } : null;
}

/** How many archived closed ones each Workspace lists (done ones not yet archived are always listed, up to `OPEN_LIMIT`). */
const LIST_LIMIT = 25;
const OPEN_LIMIT = 100;

export function recordClosed(c: Omit<ClosedSession, 'id' | 'closedAt'>): string {
  const cs: ClosedSession = { ...c, id: `cs_${randomUUID().slice(0, 8)}`, closedAt: Date.now() };
  db.prepare(`INSERT INTO closed_sessions (id, workspace_id, closed_at, json) VALUES (?, ?, ?, ?)`).run(cs.id, cs.workspaceId, cs.closedAt, JSON.stringify(cs));
  remember({ kind: 'note', ref: cs.id, workspaceId: cs.workspaceId, text: `Closed "${cs.name}"${cs.branch ? ` (${cs.branch})` : ''}: ${cs.reason}. Reopen with ${cs.id}.` });
  return cs.id;
}

/** The worktree stayed after all (git refused to remove it). */
export function setWorktreeKept(id: string, kept: string[]) {
  const cs = getClosed(id);
  if (!cs) return;
  cs.worktreeKept = true;
  cs.kept = [...cs.kept, ...kept];
  db.prepare(`UPDATE closed_sessions SET json = ? WHERE id = ?`).run(JSON.stringify(cs), id);
}

/**
 * What the worktree sweep (worktrees/sweep.ts) needs to know of the Session that had this folder: its newest record, or
 * null when there is none or it was reopened (then it may be in use again). `asWorktree`: closed as a worktree, so its
 * tree was clean or dropped on purpose.
 */
export function closedWorktree(dir: string): { asWorktree: boolean } | null {
  const row = db.prepare(`SELECT json, reopened_at FROM closed_sessions WHERE json_extract(json, '$.cwd') = ? ORDER BY closed_at DESC LIMIT 1`).get(dir) as { json: string; reopened_at: number | null } | undefined;
  if (!row || row.reopened_at !== null) return null;
  return { asWorktree: parseJson<ClosedSession>(row.json).isWorktree };
}

export function getClosed(id: string): ClosedSession | null {
  const row = db.prepare(`SELECT json FROM closed_sessions WHERE id = ?`).get(id) as { json: string } | undefined;
  return row ? parseJson<ClosedSession>(row.json) : null;
}

/**
 * A closed Session's conversation, read-only: its agent's own transcript (it outlives the tab and the worktree). Null
 * for an unknown id, an agent with no session id, or a harness with no transcript to read. OpenCode, Codex and Devin
 * are read by their session id only, never "the newest in the folder", which could be another Session's.
 */
export async function closedContent(id: string): Promise<ChannelContent | null> {
  const cs = getClosed(id);
  if (!cs?.agentSessionId) return null;
  if (cs.agentKind === 'claude') {
    const tracker = getTracker(cs.agentSessionId, cs.cwd, { pane: true });
    if (!tracker) return null;
    await tracker.refresh();
    return { mode: 'transcript', sessionId: tracker.sessionId, messages: tracker.messages };
  }
  if (cs.agentKind === 'opencode') {
    const located = locateOpencodeSession(cs.agentSessionId, cs.cwd);
    if (!located || located.sessionId !== cs.agentSessionId) return null;
    const tracker = new OpencodeTracker(located);
    await tracker.refresh();
    return { mode: 'transcript', sessionId: tracker.sessionId, messages: tracker.messages };
  }
  if (cs.agentKind === 'codex') {
    const file = locateCodexRollout(cs.agentSessionId, '');
    if (!file) return null;
    const tracker = new CodexTracker(file, cs.agentSessionId);
    await tracker.refresh();
    return { mode: 'transcript', sessionId: tracker.sessionId, messages: tracker.messages };
  }
  if (cs.agentKind === 'devin') {
    const session = locateDevinSession(cs.agentSessionId, '');
    if (!session) return null;
    const tracker = new DevinTracker(session);
    await tracker.refresh();
    return { mode: 'transcript', sessionId: tracker.sessionId, messages: tracker.messages };
  }
  return null;
}

/**
 * Closed and not reopened, newest first, as list items (`completedAt`, `archivedAt`, their last plan and progress):
 * every one still in the list (not archived, up to `OPEN_LIMIT`), then the newest `limit` archived ones.
 */
export function listClosed(workspaceId: string, limit = LIST_LIMIT): ClosedSession[] {
  const rows = db
    .prepare(
      `SELECT c.json, l.archived_at FROM closed_sessions c
       LEFT JOIN list_items l ON l.orchestrator_id = json_extract(c.json, '$.orchestratorId')
       WHERE c.workspace_id = ? AND c.reopened_at IS NULL ORDER BY c.closed_at DESC`,
    )
    .all(workspaceId) as { json: string; archived_at: number | null }[];
  const open = rows.filter((r) => r.archived_at === null).slice(0, OPEN_LIMIT);
  const archived = rows.filter((r) => r.archived_at !== null).slice(0, limit);
  return [...open, ...archived].map((r) => {
    const c = parseJson<ClosedSession>(r.json);
    return closedItem(c, getPlan(c.orchestratorId));
  });
}

/** The flags that resume an agent's own conversation. */
function resumeArgs(kind: string, sessionId: string | null): string[] {
  if (!sessionId) return [];
  if (kind === 'claude') return ['--resume', sessionId];
  if (kind === 'opencode') return ['--session', sessionId];
  if (kind === 'codex') return ['resume', sessionId];
  if (kind === 'devin') return ['--resume', sessionId];
  return [];
}

/** Put a removed worktree back from its branch (local, else the remote's). */
async function restoreWorktree(root: string, cwd: string, branch: string) {
  const local = await run('git', ['-C', root, 'rev-parse', '--verify', '--quiet', `refs/heads/${branch}`]).then(() => true, () => false);
  if (local) {
    await run('git', ['-C', root, 'worktree', 'add', cwd, branch], { timeout: 60_000 });
    return;
  }
  await run('git', ['-C', root, 'fetch', 'origin', branch], { timeout: 60_000 });
  await run('git', ['-C', root, 'worktree', 'add', '-b', branch, cwd, `origin/${branch}`], { timeout: 60_000 });
}

export async function reopenSession(fleet: Fleet, id: string): Promise<{ tabId: string; paneId: string; resumed: boolean }> {
  const cs = getClosed(id);
  if (!cs) throw new Error(`No closed session ${id}`);
  const ws = fleet.state.workspaces.find((w) => w.id === cs.workspaceId);
  if (!ws) throw new Error(`Its Workspace (${cs.workspaceId}) isn't open in herdr`);
  // One at a time with worktree removals (worktrees/retire.ts): once the tab is in it, the sweep leaves it alone.
  const { tab, cwd } = await withWorktrees(async () => {
    if (cs.isWorktree && cs.branch && !existsSync(cs.cwd)) {
      if (!ws.root) throw new Error(`${ws.name} has no folder to re-add the worktree in`);
      await restoreWorktree(ws.root, cs.cwd, cs.branch);
    }
    const cwd = existsSync(cs.cwd) ? cs.cwd : (ws.root ?? cs.cwd);
    return { tab: await createTab(ws.id, cwd, cs.name.slice(0, 48)), cwd };
  });
  if (cs.requestId || cs.branch) {
    await stampPane(tab.paneId, {
      [PARENT_TOKEN]: ws.id,
      ...(cs.requestId ? { [REQUEST_TOKEN]: cs.requestId } : {}),
      ...(cs.kind ? { [KIND_TOKEN]: cs.kind } : {}),
      ...(cs.branch ? { [BRANCH_TOKEN]: cs.branch } : {}),
    });
  }
  const args = resumeArgs(cs.agentKind, cs.agentSessionId);
  const name = freeAgentName(cs.agentKind, await getSnapshot());
  // A Session moved from another machine has no conversation to resume: its handoff is its first message, once.
  await startWithHandoff(cs, tab.paneId, (first) => startWhenShellReady(tab.paneId, cs.agentKind, name, [...args, ...first]));
  if (cs.isWorktree) acceptOwnWorktreeTrust(tab.paneId, cwd);
  db.prepare(`UPDATE closed_sessions SET reopened_at = ?, reopened_as = ? WHERE id = ?`).run(Date.now(), tab.tabId, id);
  const req = cs.requestId ? getRequest(cs.requestId) : null;
  if (req) {
    if (req.status === 'done') req.status = 'in-progress';
    req.sessions.push({ orchestratorId: tab.tabId, paneId: tab.paneId, label: cs.name });
    saveRequest(req);
  }
  remember({ kind: 'note', ref: cs.id, workspaceId: cs.workspaceId, text: `Reopened "${cs.name}" as ${tab.tabId}${args.length ? ' (same conversation)' : ''}.` });
  fleet.refreshNow?.();
  return { ...tab, resumed: args.length > 0 };
}
