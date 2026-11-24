import { randomUUID } from 'node:crypto';
import type { MemoryHit, RequestRecord } from '@shephrd/shared';
import { redact } from '../redact.ts';
import { db, parseJson } from '../store/db.ts';

/**
 * The ledger and the local memory the Workspace agent (and Project agents, through `recall`) retrieve from.
 *
 * - **Ledger**: every request you give the Workspace agent, the refined prompt it sent, the Session(s) it went to and
 *   the PRs that came out — linked both ways, so "which session did X" and "what was PR #424 for" are one lookup.
 * - **Memory**: an FTS5 index (BM25 ranking, porter stemming) over requests, session reports, PR titles, plans and the
 *   sessions' closing replies. Local, in `shephrd.db`; nothing leaves the Mac.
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
  CREATE VIRTUAL TABLE IF NOT EXISTS memory USING fts5(
    text, kind UNINDEXED, ref UNINDEXED, workspace_id UNINDEXED, ts UNINDEXED,
    tokenize = 'porter unicode61'
  );
`);

// ---- Workspace agent sessions -------------------------------------------------------

export function agentSession(workspaceId: string): { sessionId: string; root: string } | null {
  const row = db.prepare(`SELECT session_id, root FROM workspace_agents WHERE workspace_id = ?`).get(workspaceId) as { session_id: string; root: string } | undefined;
  return row ? { sessionId: row.session_id, root: row.root } : null;
}

export function saveAgentSession(workspaceId: string, sessionId: string, root: string) {
  db.prepare(`INSERT OR REPLACE INTO workspace_agents (workspace_id, session_id, root, updated_at) VALUES (?, ?, ?, ?)`).run(workspaceId, sessionId, root, Date.now());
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

// ---- Memory (FTS5) ----------------------------------------------------------------------

export function remember(e: { kind: MemoryHit['kind']; ref: string; workspaceId: string; text: string; ts?: number }) {
  const text = redact(e.text.trim().slice(0, 8000));
  if (!text) return;
  db.prepare(`INSERT INTO memory (text, kind, ref, workspace_id, ts) VALUES (?, ?, ?, ?, ?)`).run(text, e.kind, e.ref, e.workspaceId, e.ts ?? Date.now());
}

/**
 * The memory entries of one kind about one ref (a Project's `report`s, say) in one Workspace since `since`, oldest
 * first. Exact column filters, no FTS match: the standups read a Project's own reports this way.
 */
export function memoriesOf(kind: MemoryHit['kind'], ref: string, workspaceId: string, since: number, limit = 20): { text: string; ts: number }[] {
  const rows = db
    .prepare(`SELECT text, ts FROM memory WHERE kind = ? AND ref = ? AND workspace_id = ? AND ts >= ? ORDER BY ts DESC LIMIT ?`)
    .all(kind, ref, workspaceId, since, limit) as { text: string; ts: number }[];
  return rows.map((r) => ({ text: r.text, ts: Number(r.ts) })).reverse();
}

/** Turn free text into an FTS5 query: each word a prefix term, OR-ed, so phrasing doesn't have to match. */
function ftsQuery(q: string): string | null {
  const words = q.toLowerCase().match(/[\p{L}\p{N}_]{2,}/gu)?.slice(0, 16) ?? [];
  return words.length ? words.map((w) => `"${w}"*`).join(' OR ') : null;
}

/**
 * Local recall: BM25 over the memory index, with a gentle recency boost (a week-old hit needs to match ~1.5× better
 * than today's). Scoped to one Workspace unless `workspaceId` is null.
 */
export function recall(query: string, workspaceId: string | null, limit = 8): MemoryHit[] {
  const match = ftsQuery(query);
  if (!match) return [];
  const rows = db
    .prepare(
      `SELECT text, kind, ref, workspace_id, ts, bm25(memory) AS rank FROM memory
       WHERE memory MATCH ? ${workspaceId ? 'AND workspace_id = ?' : ''} ORDER BY rank LIMIT 50`,
    )
    .all(...(workspaceId ? [match, workspaceId] : [match])) as { text: string; kind: MemoryHit['kind']; ref: string; workspace_id: string; ts: number; rank: number }[];
  const now = Date.now();
  return rows
    .map((r) => {
      const days = Math.max(0, (now - Number(r.ts)) / 86_400_000);
      // bm25() is lower-is-better (negative); flip it and damp by age.
      const score = -r.rank / (1 + Math.log1p(days) * 0.25);
      return { kind: r.kind, ref: r.ref, workspaceId: r.workspace_id, text: r.text.slice(0, 600), ts: Number(r.ts), score };
    })
    .sort((a, b) => b.score - a.score)
    .slice(0, limit);
}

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
