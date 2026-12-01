import { randomUUID } from 'node:crypto';
import type { RequestRecord } from '@shephrd/shared';
import { remember } from '../memory/memory.ts';
import { db, parseJson } from '../store/db.ts';

/**
 * The ledger and the local memory the Workspace agent (and Project agents, through `recall`) retrieve from.
 *
 * - **Ledger**: every request you give the Workspace agent, the refined prompt it sent, the Session(s) it went to and
 *   the PRs that came out — linked both ways, so "which session did X" and "what was PR #424 for" are one lookup.
 * - **Memory**: an FTS5 index (BM25 ranking, porter stemming) over requests, session reports, PR titles, plans and the
 *   sessions' closing replies. Local, in `shephrd.db`; nothing leaves the Mac. It now lives in `memory/memory.ts`
 *   (hybrid keyword + vector recall, recency and importance, dedupe; the `memory` table is created there).
 */

db.exec(`
  CREATE TABLE IF NOT EXISTS requests (
    id TEXT PRIMARY KEY,
    workspace_id TEXT NOT NULL,
    updated_at INTEGER NOT NULL,
    json TEXT NOT NULL
  );
  CREATE INDEX IF NOT EXISTS requests_ws ON requests (workspace_id, updated_at);
  CREATE TABLE IF NOT EXISTS workspace_agents (
    workspace_id TEXT PRIMARY KEY,
    session_id TEXT NOT NULL,
    root TEXT NOT NULL,
    updated_at INTEGER NOT NULL
  );
`);

// The driver the session id belongs to (`sdk` or `acpx-claude`/`acpx-codex`): sessions don't port across harnesses,
// so a start on another driver must not resume it (docs/plans/orchestrator-harness.md).
const agentCols = db.prepare(`PRAGMA table_info(workspace_agents)`).all() as { name: string }[];
if (!agentCols.some((c) => c.name === 'driver')) db.exec(`ALTER TABLE workspace_agents ADD COLUMN driver TEXT NOT NULL DEFAULT 'sdk'`);
// The handoff a fresh session started with after a driver switch. The system prompt is rebuilt on every start, so a
// resume (after the idle shutdown or a restart) has to carry it again or the session forgets what came before it.
if (!agentCols.some((c) => c.name === 'handoff')) db.exec(`ALTER TABLE workspace_agents ADD COLUMN handoff TEXT`);

// ---- Workspace agent sessions -------------------------------------------------------

export function agentSession(workspaceId: string): { sessionId: string; root: string; driver: string; handoff: string | null } | null {
  const row = db.prepare(`SELECT session_id, root, driver, handoff FROM workspace_agents WHERE workspace_id = ?`).get(workspaceId) as { session_id: string; root: string; driver: string; handoff: string | null } | undefined;
  return row ? { sessionId: row.session_id, root: row.root, driver: row.driver, handoff: row.handoff } : null;
}

export function saveAgentSession(workspaceId: string, sessionId: string, root: string, driver = 'sdk', handoff: string | null = null) {
  db.prepare(`INSERT OR REPLACE INTO workspace_agents (workspace_id, session_id, root, driver, handoff, updated_at) VALUES (?, ?, ?, ?, ?, ?)`).run(workspaceId, sessionId, root, driver, handoff, Date.now());
}

// ---- Requests -------------------------------------------------------------------------

const put = db.prepare(`INSERT OR REPLACE INTO requests (id, workspace_id, updated_at, json) VALUES (?, ?, ?, ?)`);

export function saveRequest(r: RequestRecord): RequestRecord {
  r.updatedAt = Date.now();
  put.run(r.id, r.workspaceId, r.updatedAt, JSON.stringify(r));
  return r;
}

export function getRequest(id: string): RequestRecord | null {
  const row = db.prepare(`SELECT json FROM requests WHERE id = ?`).get(id) as { json: string } | undefined;
  return row ? parseJson<RequestRecord>(row.json) : null;
}

export function listRequests(workspaceId: string, limit = 50): RequestRecord[] {
  const rows = db.prepare(`SELECT json FROM requests WHERE workspace_id = ? ORDER BY updated_at DESC LIMIT ?`).all(workspaceId, limit) as { json: string }[];
  return rows.map((r) => parseJson<RequestRecord>(r.json));
}

export function newRequest(workspaceId: string, text: string, prompt: string | null): RequestRecord {
  const now = Date.now();
  const r: RequestRecord = { id: `req_${randomUUID().slice(0, 8)}`, workspaceId, text, prompt, status: 'open', sessions: [], prs: [], createdAt: now, updatedAt: now };
  saveRequest(r);
  remember({ kind: 'request', ref: r.id, workspaceId, text: `${text}${prompt ? `\n${prompt}` : ''}` });
  return r;
}

/** The open request a Session works on (by its stamped request id, else by pane). */
export function requestForSession(requestId: string | null, paneId: string): RequestRecord | null {
  if (requestId) return getRequest(requestId);
  const rows = db.prepare(`SELECT json FROM requests WHERE json LIKE ? ORDER BY updated_at DESC LIMIT 1`).all(`%"paneId":"${paneId}"%`) as { json: string }[];
  return rows[0] ? parseJson<RequestRecord>(rows[0].json) : null;
}

export function linkPr(r: RequestRecord, url: string, title: string | null): boolean {
  if (r.prs.some((p) => p.url === url)) return false;
  const number = Number(url.match(/\/pull\/(\d+)/)?.[1] ?? NaN);
  r.prs.push({ url, number: Number.isFinite(number) ? number : null, title });
  if (r.status === 'open' || r.status === 'in-progress') r.status = 'review';
  saveRequest(r);
  remember({ kind: 'pr', ref: url, workspaceId: r.workspaceId, text: `PR ${url}${title ? ` ${title}` : ''} for request ${r.id}: ${r.text}` });
  return true;
}

// ---- Memory ------------------------------------------------------------------------------
// Moved to memory/memory.ts (hybrid recall, dedupe, consolidation); re-exported so existing imports keep working.
export { memoriesOf, recall, recallAsync, remember } from '../memory/memory.ts';

/**
 * The requests that came from the Workspace agent's chat (`RequestRecord.chat`: `answer_question`, `ask_decision`),
 * newest first. They are kept apart from `listRequests` so a run of chat answers never pushes a Session's request out
 * of the "Needs you" window.
 */
export function listChatRequests(workspaceId: string, limit = 100): RequestRecord[] {
  const rows = db.prepare(`SELECT json FROM requests WHERE workspace_id = ? AND json LIKE '%"chat":{%' ORDER BY updated_at DESC LIMIT ?`).all(workspaceId, limit) as { json: string }[];
  return rows.map((r) => parseJson<RequestRecord>(r.json));
}

/**
 * The decisions asked in one chat (`chat.kind` `decision` anchored on `paneId`: `agent:<workspaceId>` for the headless
 * Workspace agent, else a herdr pane), newest first: what `ChatMessage.decision` is attached from (chat-decisions.ts).
 */
export function listPaneDecisions(paneId: string, limit = 50): RequestRecord[] {
  const rows = db
    .prepare(`SELECT json FROM requests WHERE instr(json, '"kind":"decision"') > 0 AND instr(json, ?) > 0 ORDER BY updated_at DESC LIMIT ?`)
    .all(`"paneId":${JSON.stringify(paneId)}`, limit) as { json: string }[];
  return rows.map((r) => parseJson<RequestRecord>(r.json)).filter((r) => r.chat?.kind === 'decision' && r.chat.anchor.paneId === paneId);
}
