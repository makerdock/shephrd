// Recall-quality eval: the old recall (FTS5 BM25 + mild recency, copied below as `legacyRecall`) against the new hybrid
// recall, on one fixture of past memories and natural-language queries (fixtures/recall-eval.json). Prints a
// before/after table and fails if the new recall regresses below its floor or below the old one.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { randomUUID } from 'node:crypto';
import type { MemoryHit, MemoryKind } from '@shephrd/shared';
import { db } from '../store/db.ts';
import { recall, remember, withSchemaRetry } from './memory.ts';

interface Fixture {
  memories: { ref: string; kind: MemoryKind; daysAgo: number; text: string }[];
  queries: { q: string; expect: string[] }[];
}

const fixture = JSON.parse(fs.readFileSync(path.join(import.meta.dirname, 'fixtures', 'recall-eval.json'), 'utf8')) as Fixture;
const DAY = 86_400_000;

/** Turn free text into an FTS5 query: each word a prefix term, OR-ed, so phrasing doesn't have to match. (The old one.) */
function legacyFtsQuery(q: string): string | null {
  const words = q.toLowerCase().match(/[\p{L}\p{N}_]{2,}/gu)?.slice(0, 16) ?? [];
  return words.length ? words.map((w) => `"${w}"*`).join(' OR ') : null;
}

/**
 * Local recall: BM25 over the memory index, with a gentle recency boost (a week-old hit needs to match ~1.5× better
 * than today's). Scoped to one Workspace unless `workspaceId` is null. (The recall this PR replaced, verbatim.)
 */
function legacyRecall(query: string, workspaceId: string | null, limit = 8, now = Date.now()): { ref: string }[] {
  const match = legacyFtsQuery(query);
  if (!match) return [];
  // withSchemaRetry: the test files share one database, and another one's CREATE TABLE can land mid-query.
  const rows = withSchemaRetry(() => db
    .prepare(
      `SELECT text, kind, ref, workspace_id, ts, bm25(memory) AS rank FROM memory
       WHERE memory MATCH ? ${workspaceId ? 'AND workspace_id = ?' : ''} ORDER BY rank LIMIT 50`,
    )
    .all(...(workspaceId ? [match, workspaceId] : [match]))) as { text: string; kind: MemoryHit['kind']; ref: string; workspace_id: string; ts: number; rank: number }[];
  return rows
    .map((r) => {
      const days = Math.max(0, (now - Number(r.ts)) / 86_400_000);
      // bm25() is lower-is-better (negative); flip it and damp by age.
      const score = -r.rank / (1 + Math.log1p(days) * 0.25);
      return { ref: r.ref, score };
    })
    .sort((a, b) => b.score - a.score)
    .slice(0, limit);
}

export interface EvalScore {
  hitAt1: number;
  recallAt3: number;
  recallAt5: number;
  mrr: number;
  misses: string[];
}

function score(run: (q: string) => { ref: string }[]): EvalScore {
  let h1 = 0;
  let r3 = 0;
  let r5 = 0;
  let rr = 0;
  const misses: string[] = [];
  for (const { q, expect } of fixture.queries) {
    const refs = run(q).map((h) => h.ref);
    const rank = refs.findIndex((r) => expect.includes(r));
    if (rank === 0) h1++;
    if (rank >= 0 && rank < 3) r3++;
    if (rank >= 0 && rank < 5) r5++;
    if (rank >= 0) rr += 1 / (rank + 1);
    else misses.push(q);
  }
  const n = fixture.queries.length;
  const r = (x: number) => Math.round((x / n) * 1000) / 1000;
  return { hitAt1: r(h1), recallAt3: r(r3), recallAt5: r(r5), mrr: r(rr), misses };
}

/** The floor the new recall must keep (a little under what it scores today, so tuning can't silently regress it). */
const FLOOR = { hitAt1: 0.75, recallAt5: 0.95, mrr: 0.85 };

test('recall eval: hybrid recall beats the old BM25 recall on the fixture', (t) => {
  const ws = `ws-eval-${randomUUID().slice(0, 8)}`;
  const now = Date.now();
  // Oldest first, the way they would have been written.
  for (const m of [...fixture.memories].sort((a, b) => b.daysAgo - a.daysAgo)) {
    remember({ kind: m.kind, ref: m.ref, workspaceId: ws, text: m.text, ts: now - m.daysAgo * DAY });
  }
  const before = score((q) => legacyRecall(q, ws, 10, now));
  const after = score((q) => recall(q, ws, 10, { now, touch: false }));
  const row = (name: string, s: EvalScore) => `| ${name.padEnd(22)} | ${s.hitAt1.toFixed(3)} | ${s.recallAt3.toFixed(3)} | ${s.recallAt5.toFixed(3)} | ${s.mrr.toFixed(3)} |`;
  const table = [
    `Recall eval: ${fixture.memories.length} memories, ${fixture.queries.length} queries`,
    '| recall                 | hit@1 | rec@3 | rec@5 | MRR   |',
    '|------------------------|-------|-------|-------|-------|',
    row('before (BM25 + recency)', before),
    row('after (hybrid)', after),
    `misses before: ${before.misses.length ? before.misses.join(' · ') : 'none'}`,
    `misses after: ${after.misses.length ? after.misses.join(' · ') : 'none'}`,
  ].join('\n');
  // A diagnostic, so `npm test` shows the table in its report.
  for (const line of table.split('\n')) t.diagnostic(line);
  if (process.env.SHEPHRD_EVAL_OUT) fs.writeFileSync(process.env.SHEPHRD_EVAL_OUT, JSON.stringify({ before, after }, null, 2));

  assert.ok(after.mrr > before.mrr, table);
  assert.ok(after.recallAt5 >= before.recallAt5, table);
  assert.ok(after.hitAt1 >= FLOOR.hitAt1 && after.recallAt5 >= FLOOR.recallAt5 && after.mrr >= FLOOR.mrr, table);
});
