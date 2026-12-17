import { randomBytes } from 'node:crypto';
import type { AttentionPr, FeedbackCategory, FeedbackReport, FeedbackVerdict, RequestRecord } from '@shephrd/shared';
import { db } from '../store/db.ts';

/**
 * `submit_feedback`: a Session, Project or Worker flags a problem to the Workspace agent — stuck in a loop, something
 * failing again after retries, or something weird that does not work as it expects (the tooling, the environment,
 * Shephrd itself, its own setup). It is not for progress: that is `report_to_workspace`.
 *
 * A report is stored here, goes to the Workspace agent at once as a `[report]` it must triage, and shows on the user's
 * "Needs you" as an informational `report` card (`feedback:<id>` in attention.ts) until dismissed. Triage
 * (`triage_feedback`, the Workspace agent's own tool) records a verdict: `valid` — with the fix Session it spawned or
 * pointed at it — or `invalid` / `duplicate` with the reason. The verdict joins the card's summary when it is in.
 *
 * The card then follows its fix (`feedbackProgress`, applied in attention.ts on every rebuild): it clears itself into the
 * Cleared history when the fix Session's request is done or every PR it opened merged, or when the verdict is invalid /
 * duplicate; until then its summary says where the fix is ("Fix: PR #246 open"), so the card never claims a fix is
 * underway after it landed.
 */

db.exec(`
  CREATE TABLE IF NOT EXISTS feedback_reports (
    id TEXT PRIMARY KEY,
    workspace_id TEXT NOT NULL,
    orchestrator_id TEXT,
    pane_id TEXT NOT NULL,
    reporter TEXT NOT NULL,
    category TEXT NOT NULL,
    title TEXT NOT NULL,
    details TEXT NOT NULL,
    status TEXT NOT NULL,
    triage_note TEXT,
    triaged_at INTEGER,
    session_id TEXT,
    at INTEGER NOT NULL
  );
  CREATE INDEX IF NOT EXISTS feedback_reports_ws ON feedback_reports (workspace_id, at);
`);

/** A bad feedback call: 400, the fix is the caller's. */
export class FeedbackError extends Error {
  status = 400;
}

const CATEGORIES = new Set<FeedbackCategory>(['stuck', 'failing', 'weird', 'other']);
const VERDICTS = new Set<FeedbackVerdict>(['valid', 'invalid', 'duplicate']);

/** Validate what an agent reports. Caps mirror the other agent-facing stores; nothing here is optional but the category. */
export function readFeedbackBody(body: unknown): { category: FeedbackCategory; title: string; details: string } {
  const b = (body ?? {}) as Record<string, unknown>;
  const title = typeof b.title === 'string' ? b.title.trim() : '';
  const details = typeof b.details === 'string' ? b.details.trim() : '';
  if (!title) throw new FeedbackError('title is required: one line on what is wrong');
  if (!details) throw new FeedbackError('details is required: what you tried, what happened, what you expected');
  const category = (typeof b.category === 'string' && CATEGORIES.has(b.category as FeedbackCategory) ? b.category : 'other') as FeedbackCategory;
  return { category, title: title.slice(0, 200), details: details.slice(0, 4000) };
}

interface Row {
  id: string;
  workspace_id: string;
  orchestrator_id: string | null;
  pane_id: string;
  reporter: string;
  category: string;
  title: string;
  details: string;
  status: string;
  triage_note: string | null;
  triaged_at: number | null;
  session_id: string | null;
  at: number;
}

function toReport(r: Row): FeedbackReport {
  return {
    id: r.id,
    workspaceId: r.workspace_id,
    orchestratorId: r.orchestrator_id,
    paneId: r.pane_id,
    reporter: r.reporter,
    category: r.category as FeedbackCategory,
    title: r.title,
    details: r.details,
    status: r.status as FeedbackReport['status'],
    triageNote: r.triage_note,
    triagedAt: r.triaged_at,
    sessionId: r.session_id,
    at: r.at,
  };
}

export function submitFeedback(input: {
  workspaceId: string;
  orchestratorId: string | null;
  paneId: string;
  reporter: string;
  category: FeedbackCategory;
  title: string;
  details: string;
}): FeedbackReport {
  const report: FeedbackReport = { ...input, id: `fb-${randomBytes(4).toString('hex')}`, status: 'new', triageNote: null, triagedAt: null, sessionId: null, at: Date.now() };
  db.prepare(
    `INSERT INTO feedback_reports (id, workspace_id, orchestrator_id, pane_id, reporter, category, title, details, status, triage_note, triaged_at, session_id, at)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, NULL, NULL, NULL, ?)`,
  ).run(report.id, report.workspaceId, report.orchestratorId, report.paneId, report.reporter, report.category, report.title, report.details, report.status, report.at);
  return report;
}

export function getFeedback(id: string): FeedbackReport | null {
  const row = db.prepare(`SELECT * FROM feedback_reports WHERE id = ?`).get(id) as Row | undefined;
  return row ? toReport(row) : null;
}

/**
 * The reports a Workspace's cards are built from: the newest few weeks' worth, capped, newest first. A report only
 * leaves the user's "Needs you" by dismissal, but nothing older than this is ever shown again.
 */
export function listFeedback(workspaceId: string, limit = 12): FeedbackReport[] {
  const since = Date.now() - 14 * 24 * 60 * 60_000;
  const rows = db.prepare(`SELECT * FROM feedback_reports WHERE workspace_id = ? AND at > ? ORDER BY at DESC LIMIT ?`).all(workspaceId, since, limit) as unknown as Row[];
  return rows.map(toReport);
}

/**
 * The Workspace agent's triage verdict. `note` is required — one line the user can read on the card; for a `valid`
 * verdict `sessionId` names the fix Session it spawned or pointed at the problem. A report is triaged once: a second
 * call is refused unless it repeats the same verdict.
 */
export function triageFeedback(id: string, workspaceId: string, verdict: FeedbackVerdict, note: string, sessionId: string | null): FeedbackReport {
  if (!VERDICTS.has(verdict)) throw new FeedbackError(`verdict must be one of ${[...VERDICTS].join(', ')}`);
  if (typeof note !== 'string' || !note.trim()) throw new FeedbackError('note is required: one line on why, readable by the user');
  const report = getFeedback(id);
  if (!report || report.workspaceId !== workspaceId) throw new FeedbackError(`No feedback report ${id} in this Workspace`);
  if (report.status !== 'new') {
    if (report.status === `triaged-${verdict}`) return report;
    throw new FeedbackError(`${id} is already triaged (${report.status.replace('triaged-', '')})`);
  }
  const status = `triaged-${verdict}` as FeedbackReport['status'];
  db.prepare(`UPDATE feedback_reports SET status = ?, triage_note = ?, triaged_at = ?, session_id = ? WHERE id = ?`).run(status, note.trim().slice(0, 600), Date.now(), sessionId, id);
  return { ...report, status, triageNote: note.trim().slice(0, 600), triagedAt: Date.now(), sessionId };
}

/** The fix request a `valid` verdict points at: the ledger request whose Sessions include `sessionId` (a tab or pane id). */
export function fixRequestFor<R extends Pick<RequestRecord, 'sessions'>>(sessionId: string | null, requests: readonly R[]): R | null {
  if (!sessionId) return null;
  return requests.find((r) => r.sessions.some((s) => s.orchestratorId === sessionId || s.paneId === sessionId)) ?? null;
}

/**
 * Where a feedback card stands, from its verdict and its fix (pure; attention.ts applies it):
 * - `resolve`: the card clears itself — `request-done` (the fix Session's request is done), `merged` (every PR the fix
 *   opened merged), `triaged` (invalid / duplicate: nothing to fix). `prs`: the fix's PRs as read.
 * - else `line`: one line for the card's summary on where the fix is, or null (not triaged yet, no fix Session known).
 * `read` gives a PR's last read (null when `gh` can't read it; that one is not counted as merged).
 */
export type FeedbackProgress = { resolve: 'merged' | 'request-done' | 'triaged'; prs: AttentionPr[] } | { resolve: null; line: string | null };

export function feedbackProgress(
  f: Pick<FeedbackReport, 'status' | 'sessionId'>,
  fix: Pick<RequestRecord, 'status' | 'prs'> | null,
  read: (url: string) => AttentionPr | null,
): FeedbackProgress {
  if (f.status === 'triaged-invalid' || f.status === 'triaged-duplicate') return { resolve: 'triaged', prs: [] };
  if (f.status !== 'triaged-valid' || !fix) return { resolve: null, line: null };
  const prs = fix.prs.map((p) => read(p.url)).filter((p): p is AttentionPr => !!p);
  if (fix.status === 'done') return { resolve: 'request-done', prs };
  if (fix.prs.length && prs.length === fix.prs.length && prs.every((p) => p.state === 'merged')) return { resolve: 'merged', prs };
  if (fix.status === 'cancelled') return { resolve: null, line: 'Fix: its request was cancelled, so nothing is fixing this now.' };
  const open = prs.filter((p) => p.state === 'open' || p.state === 'draft');
  if (open.length) return { resolve: null, line: `Fix: ${open.map((p) => `PR #${p.number}${p.state === 'draft' ? ' (draft)' : ''}`).join(', ')} open, not merged yet.` };
  return { resolve: null, line: 'Fix: its Session is still working; no PR yet.' };
}

/** The `[report]` line the Workspace agent triages from. The instructions ride along so no turn ever lacks them. */
export function feedbackReportText(report: FeedbackReport, ref: string): string {
  return (
    `Feedback from ${report.reporter} [${ref}] (${report.id}, ${report.category}): ${report.title} — ${report.details.slice(0, 1200)}\n` +
    `Triage it: read the reporting Session with read_session if you need evidence. If it is a real problem — in the repo, the tooling, or how Sessions run — fix it: spawn_session for it (or send_to_session to the Session that owns the area), then call triage_feedback {id: "${report.id}", verdict: "valid", sessionId: <the Session's id>, note} (a spawned Session's id comes in its [report]: triage it then). ` +
    `If it is noise, not actually a problem, or already covered, call triage_feedback {id: "${report.id}", verdict: "invalid" or "duplicate", note: why}. The user only sees an informational card; don't make a thing of it in chat unless it matters to them.`
  );
}
