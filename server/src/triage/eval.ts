import fs from 'node:fs';
import type { LayaAnswer, VerdictName } from '@shephrd/shared';
import { decide } from './facts.ts';
import { ask, layaModelDir } from './laya.ts';
import { CHECKS_FILE, readLog, type CheckRecord } from './log.ts';
import { PHRASINGS, type PhrasingId } from './questions.ts';

/**
 * Measure Laya on logged Status checks against hand labels. Never run by the server or CI.
 *
 *   node src/triage/eval.ts <labels.json> [checks.jsonl] [--json out.json]
 *
 * `labels.json` maps a checkId to `{ "verdict": VerdictName, "asks": boolean, "note"?: string }`.
 * For every labelled check and every phrasing in `PHRASINGS` it reports Laya's raw Verdict (before
 * facts) and the final Verdict (after facts) separately, plus the "asking you" probability, so a
 * fact-decided Verdict is never counted as a Laya win.
 */

interface Label {
  verdict: VerdictName;
  asks: boolean;
  note?: string;
}

const args = process.argv.slice(2);
const jsonAt = args.indexOf('--json');
const jsonOut = jsonAt >= 0 ? args.splice(jsonAt, 2)[1] : undefined;
const [labelsFile, checksFile = CHECKS_FILE] = args;
if (!labelsFile) {
  console.error('usage: node src/triage/eval.ts <labels.json> [checks.jsonl] [--json out.json]');
  process.exit(2);
}

const labels = JSON.parse(fs.readFileSync(labelsFile, 'utf8')) as Record<string, Label>;
const checks = readLog<CheckRecord>(checksFile).filter((c) => labels[c.checkId]);
console.log(`${checks.length} labelled checks from ${checksFile}`);

const { Laya } = await import('@receptron/laya');
const laya = await Laya.load({ modelDir: layaModelDir() });

const pct = (n: number, d: number) => (d ? `${((100 * n) / d).toFixed(0)}%` : '–');

/** Area under the ROC curve: P(a random "asks" case scores above a random "doesn't ask" case). */
function auc(pos: number[], neg: number[]): number {
  if (!pos.length || !neg.length) return NaN;
  let wins = 0;
  for (const p of pos) for (const n of neg) wins += p > n ? 1 : p === n ? 0.5 : 0;
  return wins / (pos.length * neg.length);
}

const rows: Record<string, unknown>[] = [];
for (const id of Object.keys(PHRASINGS) as PhrasingId[]) {
  let raw = 0;
  let final = 0;
  let layaDecided = 0;
  let layaDecidedRight = 0;
  const confusion = new Map<string, number>();
  const asksPos: number[] = [];
  const asksNeg: number[] = [];
  for (const c of checks) {
    const label = labels[c.checkId]!;
    const answer: LayaAnswer = await ask(laya, c.state, PHRASINGS[id]);
    const decision = decide(c.facts, answer);
    if (answer.verdict === label.verdict) raw++;
    if (decision.verdict === label.verdict) final++;
    if (decision.source === 'laya') {
      layaDecided++;
      if (decision.verdict === label.verdict) layaDecidedRight++;
    }
    if (answer.verdict !== label.verdict) {
      const k = `${label.verdict} → ${answer.verdict}`;
      confusion.set(k, (confusion.get(k) ?? 0) + 1);
    }
    (label.asks ? asksPos : asksNeg).push(answer.asksYou);
    rows.push({
      phrasing: id,
      checkId: c.checkId,
      tab: c.state.tab_label,
      label: label.verdict,
      laya: answer.verdict,
      layaP: +answer.probabilities[answer.verdict].toFixed(2),
      final: decision.verdict,
      source: decision.source,
      asksLabel: label.asks,
      asksYou: +answer.asksYou.toFixed(2),
    });
  }
  const n = checks.length;
  const mean = (xs: number[]) => (xs.length ? xs.reduce((a, b) => a + b, 0) / xs.length : NaN);
  const at5 = asksPos.filter((p) => p >= 0.5).length + asksNeg.filter((p) => p < 0.5).length;
  console.log(`\n== phrasing ${id}`);
  console.log(`Laya raw Verdict:   ${raw}/${n} (${pct(raw, n)})`);
  console.log(`final Verdict:      ${final}/${n} (${pct(final, n)})`);
  console.log(`decided by Laya:    ${layaDecidedRight}/${layaDecided} right (${pct(layaDecidedRight, layaDecided)})`);
  console.log(`raw misses:         ${[...confusion].map(([k, v]) => `${k} ×${v}`).join(', ') || 'none'}`);
  console.log(
    `asking you:         AUC ${auc(asksPos, asksNeg).toFixed(2)}, mean P ${mean(asksPos).toFixed(2)} (asks, n=${asksPos.length}) vs ` +
      `${mean(asksNeg).toFixed(2)} (doesn't, n=${asksNeg.length}), right at 0.5: ${at5}/${n}`,
  );
}
await laya.close();
if (jsonOut) fs.writeFileSync(jsonOut, `${JSON.stringify(rows, null, 2)}\n`);
