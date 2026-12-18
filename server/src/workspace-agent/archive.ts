import { execFile } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { existsSync } from 'node:fs';
import { oneWorktreeAdd } from '../worktrees/git.ts';
import { promisify } from 'node:util';
import type { ChannelContent, ClosedSession, ReopenResult, RequestRecord, SessionOutcome, SessionRecord, WorkKind, Workspace } from '@shephrd/shared';
import type { Fleet } from '../fleet.ts';
import { createTab, getSnapshot, stampPane } from '../herdr/client.ts';
import { BRANCH_TOKEN, KIND_TOKEN, PARENT_TOKEN, REQUEST_TOKEN } from '../herdr/model.ts';
import { freeAgentName } from '../tabs/new-tab.ts';
import { db, parseJson } from '../store/db.ts';
import { getPlan } from '../store/plans.ts';
import { closedItem, listItemsIsNew } from '../store/list-items.ts';
import { startWithHandoff } from '../machine-move/handoff.ts';
import { getTracker } from '../transcripts/claude.ts';
import { keptBySession } from '../transcripts/retained.ts';
import { OpencodeTracker, locateOpencodeSession } from '../transcripts/opencode.ts';
import { CodexTracker, locateCodexRollout } from '../transcripts/codex.ts';
import { DevinTracker, locateDevinSession } from '../transcripts/devin.ts';
import { getRequest, remember, saveRequest } from './ledger.ts';
import { CLOUD_FOOTER, type CloudSpawnInput, type CloudSpawned, spawnCloud } from '../cloud/session.ts';
import { readInstaboxPrefs } from '../cloud/prefs.ts';
import { originDefault, originRepo } from '../cloud/repo.ts';
import { inPrimaryCheckout, refuseWorkspaceRoot } from '../worktrees/primary-guard.ts';
import { mkdir } from 'node:fs/promises';
import path from 'node:path';
import { withWorktrees } from '../worktrees/retire.ts';
import { acceptOwnWorktreeTrust, briefFor, closeSettled, repoFolder, startWhenShellReady, worktreeDir } from './sessions.ts';
import { deliverNote } from './outcomes.ts';
import { carryTodos } from '../store/session-todos.ts';
import { clearClosed, getRecord, recordOpened, shortenTitle } from '../store/session-records.ts';
import { appleWork } from '../cloud/worker-runner.ts';

/**
 * Closed Projects and Sessions, so closing is reversible. `closeSession` records one before it closes anything;
 * `reopenSession` brings it back: a new tab in the same herdr workspace at the same folder (re-adding the worktree
 * from its branch if it was removed), stamped as before, running the same agent conversation (`claude --resume <id>`,
 * `opencode --session <id>`). Kept in `shephrd.db`; a reopened one leaves the list.
 */

const exec = promisify(execFile);
/** `exec`, with every `git worktree add` waiting its turn (worktrees/git.ts). */
const run = (cmd: string, args: string[], opts: { timeout?: number } = {}) => {
  const go = () => exec(cmd, args, { ...opts, encoding: 'utf8' });
  return args.includes('worktree') && args.includes('add') ? oneWorktreeAdd(go) : go();
};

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

/**
 * A record for a Session closed before `session_records` existed, from its closed-session row (by `cs_…` id, or the tab
 * id it had: its newest). Its name is the closed Session's, shortened; null when no such Session was ever closed.
 */
export function legacyRecord(id: string): SessionRecord | null {
  const row = db
    .prepare(`SELECT json FROM closed_sessions WHERE id = ? OR json_extract(json, '$.orchestratorId') = ? ORDER BY closed_at DESC LIMIT 1`)
    .get(id, id) as { json: string } | undefined;
  if (!row) return null;
  const cs = parseJson<ClosedSession>(row.json);
  const title = cs.name.replace(/^☁︎\s*/, '');
  return { id: cs.orchestratorId ?? cs.id, workspaceId: cs.workspaceId, title, shortName: shortenTitle(title), branch: cs.branch, requestId: cs.requestId, closedId: cs.id, closedAt: cs.closedAt, prs: cs.prs.map((p) => ({ url: p.url, number: p.number, title: null })), openedAt: cs.closedAt };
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

/**
 * A close that was recorded and then did not happen (its box was refused at the last look, a restart came first): the
 * record goes, so the open tab isn't listed as closed too. Never one that was reopened.
 */
export function unrecordClosed(id: string): void {
  const cs = getClosed(id);
  if (!cs || !db.prepare(`DELETE FROM closed_sessions WHERE id = ? AND reopened_at IS NULL`).run(id).changes) return;
  clearClosed(id);
  remember({ kind: 'note', ref: id, workspaceId: cs.workspaceId, text: `"${cs.name}" was not closed after all: it is still open, and ${id} is gone.` });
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
 * When the harness's own transcript is gone, the copy Shephrd kept (`transcripts/retained.ts`), marked `offline`.
 */
export async function closedContent(id: string): Promise<ChannelContent | null> {
  const cs = getClosed(id);
  if (!cs?.agentSessionId) return null;
  const own = await harnessContent(cs, cs.agentSessionId);
  if (own?.messages.length) return own;
  const kept = keptBySession(cs.agentSessionId);
  return kept?.messages.length ? { mode: 'transcript', sessionId: cs.agentSessionId, messages: kept.messages, offline: true } : own;
}

/** A closed Session's transcript from its harness's own files; null when there is none to read. */
async function harnessContent(cs: ClosedSession, sessionId: string): Promise<Extract<ChannelContent, { mode: 'transcript' }> | null> {
  if (cs.agentKind === 'claude') {
    const tracker = getTracker(sessionId, cs.cwd, { pane: true });
    if (!tracker) return null;
    await tracker.refresh();
    return { mode: 'transcript', sessionId: tracker.sessionId, messages: tracker.messages };
  }
  if (cs.agentKind === 'opencode') {
    const located = locateOpencodeSession(sessionId, cs.cwd);
    if (!located || located.sessionId !== sessionId) return null;
    const tracker = new OpencodeTracker(located);
    await tracker.refresh();
    return { mode: 'transcript', sessionId: tracker.sessionId, messages: tracker.messages };
  }
  if (cs.agentKind === 'codex') {
    const file = locateCodexRollout(sessionId, '');
    if (!file) return null;
    const tracker = new CodexTracker(file, sessionId);
    await tracker.refresh();
    return { mode: 'transcript', sessionId: tracker.sessionId, messages: tracker.messages };
  }
  if (cs.agentKind === 'devin') {
    const session = locateDevinSession(sessionId, '');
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

/** One closed Session as a list item, however old (`listClosed` is capped); null for an unknown id or one reopened since. */
export function closedOne(id: string): ClosedSession | null {
  const row = db.prepare(`SELECT json FROM closed_sessions WHERE id = ? AND reopened_at IS NULL`).get(id) as { json: string } | undefined;
  if (!row) return null;
  const c = parseJson<ClosedSession>(row.json);
  return closedItem(c, getPlan(c.orchestratorId));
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

/** The effects of a reopen (herdr, the box provider), so a test can run it against recorders and fakes. */
export interface ReopenDeps {
  createTab(workspaceId: string, cwd: string | null, label: string): Promise<{ tabId: string; paneId: string }>;
  stampPane(paneId: string, tokens: Record<string, string>): Promise<void>;
  agentName(kind: string): Promise<string>;
  startAgent(paneId: string, kind: string, name: string, args: string[]): Promise<unknown>;
  trustOwnWorktree(paneId: string, cwd: string): void;
  /** A cloud Session's new box and ☁︎ tab (`cloud/session.ts spawnCloud`). Throws a `CloudError` over the caps. */
  startBox(input: CloudSpawnInput): Promise<CloudSpawned>;
  /** Settings → Instabox is on. */
  cloudEnabled(): boolean;
  /** The Workspace's GitHub `owner/repo` and default branch: what a box clones. */
  originRepo(root: string): Promise<string | null>;
  originDefault(root: string): Promise<string>;
}

const realReopenDeps: ReopenDeps = {
  createTab,
  stampPane,
  agentName: async (kind) => freeAgentName(kind, await getSnapshot()),
  startAgent: startWhenShellReady,
  trustOwnWorktree: acceptOwnWorktreeTrust,
  startBox: (input) => spawnCloud(input),
  cloudEnabled: () => readInstaboxPrefs().enabled,
  originRepo,
  originDefault,
};

/** A Session that ran in a box: its record says so, or (older records) its tab was titled ☁︎. */
const wasCloud = (cs: ClosedSession) => cs.runner === 'cloud' || cs.name.startsWith('☁︎');

/** What a reopened cloud Session reads first: it starts a new box on its pushed branch, without the old conversation. */
function reopenBrief(cs: ClosedSession, req: RequestRecord | null, outcome: SessionOutcome): string {
  const kind: WorkKind = cs.kind ?? req?.kind ?? 'feature';
  const note = `This Session was closed and has been reopened. Its earlier box and conversation are gone; this is a new box with branch \`${cs.branch}\` checked out as it was last pushed. Read \`git log\` and the branch's PR first, then carry on from where the work stopped.`;
  const original = req?.prompt ? `\n\nThe original task:\n\n${req.prompt}` : req?.text ? `\n\nThe original request: ${req.text}` : '';
  return `${briefFor(kind, outcome)}\n\n${note}${original}${CLOUD_FOOTER}${deliverNote(outcome)}`;
}

/** The worktree a Session's branch gets on this Mac (re-added if it was removed). */
async function worktreeFor(ws: Workspace, branch: string): Promise<string> {
  const root = ws.root;
  if (!root) throw new Error(`${ws.name} has no folder to add the worktree in`);
  const dir = worktreeDir(await repoFolder(root, ws.name), branch);
  if (!existsSync(dir)) {
    await mkdir(path.dirname(dir), { recursive: true });
    await restoreWorktree(root, dir, branch).catch((err: Error) => {
      throw new Error(`Couldn't put branch ${branch} in a worktree (${err.message.split('\n')[0]}); not reopening in ${root}, the primary checkout.`);
    });
  }
  return dir;
}

/** Closed records being reopened right now: a second reopen of one would start its conversation twice in one folder. */
const reopening = new Set<string>();

/** The closed record `id`, when it can be reopened now; throws why not. Reads only the database and the fleet state. */
export function reopenable(fleet: Pick<Fleet, 'state'>, id: string): ClosedSession {
  const cs = getClosed(id);
  if (!cs) throw new Error(`No closed session ${id}`);
  if (reopening.has(id)) throw new Error(`"${cs.name}" is already being reopened`);
  const done = db.prepare(`SELECT reopened_as FROM closed_sessions WHERE id = ? AND reopened_at IS NOT NULL`).get(id) as { reopened_as: string | null } | undefined;
  if (done) throw new Error(`"${cs.name}" was already reopened${done.reopened_as ? ` as ${done.reopened_as}` : ''}`);
  if (!fleet.state.workspaces.some((w) => w.id === cs.workspaceId)) throw new Error(`Its Workspace (${cs.workspaceId}) isn't open in herdr`);
  return cs;
}

/**
 * Reopen a closed Session in a new tab. Refused while the same record is already being reopened, and for a record that
 * was reopened already (its tab, or what that tab became, is where it lives now; `card-targets.ts` `follow`).
 */
export async function reopenSession(fleet: Fleet, id: string, deps: ReopenDeps = realReopenDeps): Promise<ReopenResult> {
  const cs = reopenable(fleet, id);
  reopening.add(id);
  try {
    // Closed a moment ago and still being torn down: its worktree must not go from under the new tab.
    await closeSettled(id);
    if (!getClosed(id)) throw new Error(`"${cs.name}" was not closed after all: its tab is still open`);
    return await reopenClosed(fleet, cs, deps);
  } finally {
    reopening.delete(id);
  }
}

async function reopenClosed(fleet: Fleet, cs: ClosedSession, deps: ReopenDeps): Promise<ReopenResult> {
  const ws = fleet.state.workspaces.find((w) => w.id === cs.workspaceId);
  if (!ws) throw new Error(`Its Workspace (${cs.workspaceId}) isn't open in herdr`);
  const req = cs.requestId ? getRequest(cs.requestId) : null;
  let warning: string | null = null;
  let tab!: { tabId: string; paneId: string };
  let where: ReopenResult['where'];
  let cwd: string | null = null;
  let box: string | undefined;
  let resumedArgs: string[] = [];

  // A cloud Session's record has no checkout of its own: `cwd` is the mirror tab's folder, the Workspace root.
  if (wasCloud(cs)) {
    if (!cs.branch) throw new Error(`"${cs.name}" ran in a cloud box and has no branch recorded, so there is nothing to bring back; not reopening it in ${ws.root ?? 'the Workspace root'}.`);
    const why = await boxBlocker(deps, ws);
    let started: CloudSpawned | null = null;
    if (!why) {
      const outcome = req?.outcome ?? 'pr';
      const repo = (await deps.originRepo(ws.root!))!;
      const mac = appleWork(cs.name, `${req?.text ?? ''}\n${req?.prompt ?? ''}`, outcome);
      started = await deps
        // Needs NoMac by the same rule as a new Session (sessions.ts): its title and the user's own request, never the composed
        // brief. Unset, spawnCloud judged the title alone and a reopened Swift task whose title doesn't say so lost its Mac.
        .startBox({ ws, title: cs.name.replace(/^☁︎\s*/, ''), kind: cs.kind ?? req?.kind ?? 'feature', outcome, branch: cs.branch, base: await deps.originDefault(ws.root!), repo, requestId: cs.requestId ?? cs.id, needsMac: mac.apple, macEvidence: mac.evidence, brief: reopenBrief(cs, req, outcome) })
        .catch((err: Error) => {
          warning = err.message;
          return null;
        });
    }
    if (started) {
      tab = started;
      where = 'cloud';
      box = started.box;
      warning = started.warning;
    } else {
      // Over the caps, cloud off or no repo: its branch in a worktree on this Mac, said so, never the Workspace root.
      const reason = why ?? `starting a box failed: ${warning}`;
      ({ tab, cwd } = await withWorktrees(async () => {
        const dir = await worktreeFor(ws, cs.branch!);
        return { tab: await openLocal(deps, ws, cs, dir), cwd: dir };
      }));
      where = 'worktree';
      warning = `It ran in a cloud box and could not get a new one (${reason}), so it is reopened here in a git worktree on ${cs.branch} (${cwd}). The earlier conversation is not available; read the branch and its PR to carry on.`;
    }
  } else {
    // One at a time with worktree removals (worktrees/retire.ts): once the tab is in it, the sweep leaves it alone.
    ({ tab, cwd } = await withWorktrees(async () => {
      if (cs.isWorktree && cs.branch && !existsSync(cs.cwd)) {
        if (!ws.root) throw new Error(`${ws.name} has no folder to re-add the worktree in`);
        await restoreWorktree(ws.root, cs.cwd, cs.branch);
      }
      const dir = existsSync(cs.cwd) ? cs.cwd : (ws.root ?? cs.cwd);
      // A Session on a branch that was recorded in the primary checkout still gets a worktree of its own.
      const own = (await inPrimaryCheckout(dir, ws.root, cs.branch)) ? await worktreeFor(ws, cs.branch!) : dir;
      return { tab: await openLocal(deps, ws, cs, own), cwd: own };
    }));
    where = cs.isWorktree || (cs.branch && cwd !== ws.root) ? 'worktree' : 'folder';
    resumedArgs = resumeArgs(cs.agentKind, cs.agentSessionId);
  }
  return finishReopen(fleet, deps, cs, ws, req, tab, { where, cwd, box, warning, resumedArgs });
}

/** Why a new box can't be made (null: go ahead). */
async function boxBlocker(deps: ReopenDeps, ws: Workspace): Promise<string | null> {
  if (!deps.cloudEnabled()) return 'Instabox is off in Settings';
  if (!ws.root) return `${ws.name} has no folder`;
  if (!(await deps.originRepo(ws.root))) return `${ws.name} has no GitHub origin remote`;
  return null;
}

/** A local tab for the closed Session at `cwd`, which the guard has checked is not the Workspace root of a branch. */
async function openLocal(deps: ReopenDeps, ws: Workspace, cs: ClosedSession, cwd: string): Promise<{ tabId: string; paneId: string }> {
  await refuseWorkspaceRoot(cwd, ws.root, cs.branch);
  const tab = await deps.createTab(ws.id, cwd, cs.name.replace(/^☁︎\s*/, '').slice(0, 48));
  await stampReopened(deps, ws, cs, tab.paneId);
  return tab;
}

async function stampReopened(deps: ReopenDeps, ws: Workspace, cs: ClosedSession, paneId: string) {
  if (!cs.requestId && !cs.branch) return;
  await deps.stampPane(paneId, {
    [PARENT_TOKEN]: ws.id,
    ...(cs.requestId ? { [REQUEST_TOKEN]: cs.requestId } : {}),
    ...(cs.kind ? { [KIND_TOKEN]: cs.kind } : {}),
    ...(cs.branch ? { [BRANCH_TOKEN]: cs.branch } : {}),
  });
}

async function finishReopen(
  fleet: Fleet,
  deps: ReopenDeps,
  cs: ClosedSession,
  ws: Workspace,
  req: RequestRecord | null,
  tab: { tabId: string; paneId: string },
  r: { where: ReopenResult['where']; cwd: string | null; box?: string; warning: string | null; resumedArgs: string[] },
): Promise<ReopenResult> {
  if (r.where !== 'cloud') {
    const name = await deps.agentName(cs.agentKind);
    // A local worktree reopened from a cloud Session has no conversation of its own to resume (`resumedArgs` is empty).
    // A Session moved from another machine has none either: its handoff is its first message, once.
    await startWithHandoff(cs, tab.paneId, (first) => deps.startAgent(tab.paneId, cs.agentKind, name, [...r.resumedArgs, ...first]));
    if (r.where === 'worktree' && r.cwd) deps.trustOwnWorktree(tab.paneId, r.cwd);
  }
  db.prepare(`UPDATE closed_sessions SET reopened_at = ?, reopened_as = ? WHERE id = ?`).run(Date.now(), tab.tabId, cs.id);
  // Its todo list is keyed by tab id, and this is a new tab: the list comes with it (store/session-todos.ts).
  if (cs.orchestratorId) carryTodos(cs.orchestratorId, tab.tabId);
  // Its name comes back too: the record of the closed tab, else one made from the closed Session's name.
  const was = getRecord(cs.id);
  recordOpened({ id: tab.tabId, workspaceId: cs.workspaceId, title: was?.title ?? cs.name, shortName: was?.shortName, branch: cs.branch, requestId: cs.requestId });
  if (req) {
    if (req.status === 'done') req.status = 'in-progress';
    req.sessions.push({ orchestratorId: tab.tabId, paneId: tab.paneId, label: cs.name });
    saveRequest(req);
  }
  const resumed = r.resumedArgs.length > 0;
  remember({ kind: 'note', ref: cs.id, workspaceId: cs.workspaceId, text: `Reopened "${cs.name}" as ${tab.tabId} ${r.where === 'cloud' ? `in a new box ${r.box}` : r.where === 'worktree' ? `in a worktree (${r.cwd})` : `in ${r.cwd}`}${resumed ? ' (same conversation)' : ' (a new conversation)'}.` });
  fleet.refreshNow?.();
  return { ...tab, resumed, where: r.where, cwd: r.cwd, ...(r.box ? { box: r.box } : {}), branch: cs.branch, warning: r.warning };
}

/**
 * Every closed Session of a Workspace, archived or not, newest first, as stored (no list-item times): the Session
 * tracker's read. Unlike `listClosed` it has no cap, so nothing drops out of the list; `archived` comes from the list item.
 */
export function listClosedAll(workspaceId: string): { closed: ClosedSession; archived: boolean }[] {
  const rows = db
    .prepare(
      `SELECT c.json, l.archived_at FROM closed_sessions c
       LEFT JOIN list_items l ON l.orchestrator_id = json_extract(c.json, '$.orchestratorId')
       WHERE c.workspace_id = ? AND c.reopened_at IS NULL ORDER BY c.closed_at DESC`,
    )
    .all(workspaceId) as { json: string; archived_at: number | null }[];
  return rows.map((r) => ({ closed: parseJson<ClosedSession>(r.json), archived: r.archived_at !== null }));
}

/** The tab ids of this Workspace's closed Sessions that were reopened (they live on as another tab). */
export function reopenedTabIds(workspaceId: string): Set<string> {
  const rows = db.prepare(`SELECT json_extract(json, '$.orchestratorId') AS id FROM closed_sessions WHERE workspace_id = ? AND reopened_at IS NOT NULL`).all(workspaceId) as { id: string | null }[];
  return new Set(rows.flatMap((r) => (r.id ? [r.id] : [])));
}
