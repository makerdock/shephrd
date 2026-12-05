import type { AttentionCleared, AttentionItem, AttentionPr, RequestRecord } from '@shephrd/shared';
import { db } from '../store/db.ts';

/**
 * Cards the server takes off "Needs you" by itself, and the history that keeps them (`attention_cleared`), so nothing
 * is lost:
 * - a card whose PR merged (on GitHub, from a card's Merge, or through the agent's `merge_pr`): gone as soon as the
 *   merge is seen, no "✓ Merged" card left to dismiss. A card that covers several PRs (a Session's question with more
 *   than one PR, a chat card naming several) goes only once every one of them is merged; until then it carries the
 *   next open one.
 * - a question card ("X is asking you", a chat answer or decision) whose request is done or cancelled.
 * - a card whose PR closed without merging (anyone closed it, here or on GitHub): "Closed #155", once every PR it covers
 *   is merged or closed ("Merged" when all of them merged).
 * - a feedback card (`feedback:<id>`, feedback.ts `feedbackProgress`) whose fix Session's request is done or whose fix
 *   PRs all merged, or that was triaged invalid / duplicate ("No fix needed").
 * - a card a newer card covers (card-dedupe.ts): "Superseded by “…”", with `supersededBy`.
 * A blocked card is a live prompt and never goes this way (a closed PR on it still shows "Closed" with Dismiss).
 * The pure rules are here; `attention.ts` applies them on the live PR-status refresh, on every rebuild and after a
 * merge.
 */

db.exec(`CREATE TABLE IF NOT EXISTS attention_cleared (id TEXT PRIMARY KEY, workspace_id TEXT NOT NULL, json TEXT NOT NULL, at INTEGER NOT NULL)`);

/** How long a cleared card stays in the history. */
export const CLEARED_TTL_MS = 7 * 24 * 60 * 60_000;
/** At most this many per Workspace, newest kept. */
export const CLEARED_MAX = 50;

/** A card a merged PR takes away: a PR card, a Session's question, a chat answer or decision. Never a live prompt. */
export function clearsOnMerge(item: AttentionItem): boolean {
  return item.kind === 'pr' || item.kind === 'done' || !!item.chat;
}

/**
 * A question card whose request ended goes; anything else stays. A Session's question ("X is asking you"): its request
 * is done or cancelled. A chat card: cancelled only, since a chat answer's request is `done` from the start and its card
 * waits on Got it (chat-cards.ts).
 */
export function endedRequest(item: AttentionItem, r: Pick<RequestRecord, 'status'> | null): 'request-done' | 'request-cancelled' | null {
  if (!r) return null;
  if (r.status === 'cancelled' && (item.kind === 'done' || item.chat)) return 'request-cancelled';
  if (r.status === 'done' && item.kind === 'done' && !item.chat) return 'request-done';
  return null;
}

/**
 * Every PR a card covers is finished: `merged` when each one merged, `closed` when each is merged or closed and at least
 * one closed without merging, else null (one still open, or one `gh` can't read). No URLs: null.
 */
export function allSettled(urls: readonly string[], read: (url: string) => AttentionPr | null): 'merged' | 'closed' | null {
  if (!urls.length) return null;
  const states = urls.map((u) => read(u)?.state);
  if (states.every((s) => s === 'merged')) return 'merged';
  return states.every((s) => s === 'merged' || s === 'closed') ? 'closed' : null;
}

/**
 * The history row's line: "Merged #155 · auto-dismissed", "Merged #155, #156 · auto-dismissed", "Closed #155 ·
 * auto-dismissed", "No fix needed · auto-dismissed" (a feedback card triaged invalid / duplicate), "Resolved by the
 * Workspace agent: <reason>" (`resolve_card`; `by` is the reason), "Superseded by “Merge
 * #152, #153?” · auto-dismissed" (`by`: the newer card's title, card-dedupe.ts).
 */
export function clearedLabel(reason: AttentionCleared['reason'], prs: readonly { number: number | null }[], by?: string | null): string {
  if (reason === 'superseded') {
    const t = (by ?? '').trim();
    return `Superseded${t ? ` by “${t.length > 60 ? `${t.slice(0, 59)}…` : t}”` : ''} · auto-dismissed`;
  }
  if (reason === 'request-done') return 'Request done · auto-dismissed';
  if (reason === 'request-cancelled') return 'Request cancelled · auto-dismissed';
  if (reason === 'triaged') return 'No fix needed · auto-dismissed';
  if (reason === 'resolved') {
    const t = (by ?? '').trim();
    return `Resolved by the Workspace agent${t ? `: ${t.length > 80 ? `${t.slice(0, 79)}…` : t}` : ''}`;
  }
  if (reason === 'approved' || reason === 'declined') {
    const t = (by ?? '').trim().replace(/\s+/g, ' ');
    return `${reason === 'approved' ? 'Approved by you' : 'Not now, by you'}${t ? `: ${t.length > 70 ? `${t.slice(0, 69)}…` : t}` : ''}`;
  }
  const refs = prs.map((p) => (p.number != null ? `#${p.number}` : null)).filter((x): x is string => !!x);
  return `${reason === 'closed' ? 'Closed' : 'Merged'}${refs.length ? ` ${refs.join(', ')}` : ''} · auto-dismissed`;
}

/** The history entry for a card cleared now. */
export function clearedEntry(item: AttentionItem, reason: AttentionCleared['reason'], prs: readonly AttentionPr[], now = Date.now(), by?: { card: string; title: string }, note?: string): AttentionCleared {
  const list = prs.map((p) => ({ url: p.url, number: p.number, repo: p.repo, title: p.title })).sort((a, b) => (a.number ?? 0) - (b.number ?? 0));
  return {
    id: item.id,
    workspaceId: item.workspaceId,
    kind: item.kind,
    title: item.title,
    label: clearedLabel(reason, list, reason === 'resolved' || reason === 'approved' || reason === 'declined' ? note : by?.title),
    reason,
    ...(by ? { supersededBy: by.card } : {}),
    ...(note ? { note } : {}),
    prs: list,
    orchestratorId: item.orchestratorId,
    requestId: item.requestId,
    at: now,
  };
}

export function saveCleared(entry: AttentionCleared) {
  db.prepare(`INSERT OR REPLACE INTO attention_cleared (id, workspace_id, json, at) VALUES (?, ?, ?, ?)`).run(entry.id, entry.workspaceId, JSON.stringify(entry), entry.at);
}

/** A Workspace's history, newest first; older than `CLEARED_TTL_MS` or past `CLEARED_MAX` is pruned here. */
export function clearedFor(workspaceId: string, now = Date.now()): AttentionCleared[] {
  db.prepare(`DELETE FROM attention_cleared WHERE workspace_id = ? AND at < ?`).run(workspaceId, now - CLEARED_TTL_MS);
  const rows = db.prepare(`SELECT json FROM attention_cleared WHERE workspace_id = ? ORDER BY at DESC`).all(workspaceId) as { json: string }[];
  if (rows.length > CLEARED_MAX) {
    db.prepare(`DELETE FROM attention_cleared WHERE workspace_id = ? AND id NOT IN (SELECT id FROM attention_cleared WHERE workspace_id = ? ORDER BY at DESC LIMIT ?)`).run(workspaceId, workspaceId, CLEARED_MAX);
  }
  return rows.slice(0, CLEARED_MAX).map((r) => JSON.parse(r.json) as AttentionCleared);
}
