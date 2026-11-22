import { randomUUID } from 'node:crypto';
import type { Alignment, AlignmentQuestion } from '@shephrd/shared';
import { db, parseJson } from './db.ts';

/**
 * Alignment interviews (voice mode). The agent asks; the app records answers. One row per interview, whole object
 * as JSON: an interview is small (a handful of questions) and always read and written whole.
 */

db.exec(`
  CREATE TABLE IF NOT EXISTS alignments (
    id TEXT PRIMARY KEY,
    orchestrator_id TEXT NOT NULL,
    started_at INTEGER NOT NULL,
    json TEXT NOT NULL
  );
  CREATE INDEX IF NOT EXISTS alignments_orch ON alignments (orchestrator_id, started_at);
`);

const put = db.prepare(`INSERT OR REPLACE INTO alignments (id, orchestrator_id, started_at, json) VALUES (?, ?, ?, ?)`);
const byId = db.prepare(`SELECT json FROM alignments WHERE id = ?`);
const latest = db.prepare(`SELECT json FROM alignments WHERE orchestrator_id = ? ORDER BY started_at DESC LIMIT 1`);
const live = db.prepare(`SELECT json FROM alignments WHERE json LIKE '%"status":"live"%' OR json LIKE '%"status":"paused"%'`);

export class AlignmentError extends Error {}

export function saveAlignment(a: Alignment): Alignment {
  put.run(a.id, a.orchestratorId, a.startedAt, JSON.stringify(a));
  return a;
}

export function newAlignment(init: Pick<Alignment, 'workspaceId' | 'orchestratorId' | 'paneId' | 'topic' | 'meetingId'>): Alignment {
  return saveAlignment({ ...init, id: randomUUID(), expected: null, questions: [], outcome: null, status: 'live', startedAt: Date.now(), endedAt: null });
}

export function getAlignment(id: string): Alignment | null {
  const row = byId.get(id) as { json: string } | undefined;
  return row ? parseJson<Alignment>(row.json) : null;
}

export function latestAlignment(orchestratorId: string): Alignment | null {
  const row = latest.get(orchestratorId) as { json: string } | undefined;
  return row ? parseJson<Alignment>(row.json) : null;
}

/** Interviews still open: at most one per Orchestrator is used, the newest. */
export function openAlignments(): Alignment[] {
  return (live.all() as unknown as { json: string }[]).map((r) => parseJson<Alignment>(r.json)).filter((a) => a.status === 'live' || a.status === 'paused');
}

export function addQuestion(a: Alignment, text: string, options: string[], expected: number | null): AlignmentQuestion {
  if (a.status === 'done' || a.status === 'cancelled') throw new AlignmentError('this interview has ended');
  const q: AlignmentQuestion = { id: randomUUID(), text: text.slice(0, 600), options: options.slice(0, 6).map((o) => o.slice(0, 80)), answer: null, answeredAt: null };
  a.questions.push(q);
  if (expected && expected > 0) a.expected = Math.min(expected, 50);
  saveAlignment(a);
  return q;
}

export function answerQuestion(a: Alignment, questionId: string, answer: string): AlignmentQuestion {
  const q = a.questions.find((x) => x.id === questionId);
  if (!q) throw new AlignmentError('unknown question');
  q.answer = answer.slice(0, 4000);
  q.answeredAt = Date.now();
  saveAlignment(a);
  return q;
}
