import type { LayaAnswer, VerdictName, VerdictSource } from '@shephrd/shared';
import { STALL_MS, duration, hasActiveRun, type DigestFacts } from './digest.ts';

/**
 * Facts overrule Laya (docs/adr/0002). In order:
 *
 * 1. A blocked Lead agent or Spawned agent (`needsYou`) → Needs-you.
 * 2. A terminal tab tag (`[done N/N]`, `[failed k/N]`) → Run-done.
 * 3. Otherwise some Verdicts are ruled out, and Laya's best remaining answer stands:
 *    - no active Fleet run → never Stalled or Run-done;
 *    - a running fleet tag (`[w3/4 dispatch 8/10]`) → not Run-done, the run hasn't reached a terminal stage;
 *    - something moved in the last 30 minutes, or an agent is working → not Stalled;
 *    - an active Fleet run, or an agent working → not Resting (Resting is idle with no active run);
 *    - nobody working and nothing moved for 30 minutes → not Progressing.
 *
 * Before 3, Laya's "asking you" answer (≥ `ASKS_YOU`, nobody working) makes the Verdict Needs-you.
 * When Laya is unavailable, the facts decide alone (`factsOnly`).
 */

/** Laya's "asking you" answer at or above this, with nobody working, makes the Verdict Needs-you. */
export const ASKS_YOU = 0.6;

export interface Decision {
  verdict: VerdictName;
  confidence: number;
  source: VerdictSource;
  fact: string | null;
}

function blockedFact(f: DigestFacts): string {
  const parts: string[] = [];
  if (f.leadStatus === 'blocked') parts.push('the Lead agent is blocked');
  const spawned = f.planners.blocked + f.tasks.blocked;
  if (spawned) parts.push(`${spawned} Spawned agent${spawned === 1 ? ' is' : 's are'} blocked`);
  return parts.join(' and ') || 'an agent is blocked';
}

/** Verdicts the facts rule out, each with the reason. */
export function ruledOut(f: DigestFacts): Map<VerdictName, string> {
  const out = new Map<VerdictName, string>();
  const active = hasActiveRun(f);
  if (!active) {
    out.set('stalled', 'no active Fleet run');
    out.set('run-done', 'no active Fleet run');
  } else if (f.runTag) {
    out.set('run-done', `the run is still at ${f.runTag}`);
  }
  // Progressing means something is moving; an idle tab quiet for 30 minutes isn't.
  if (!f.anyWorking && f.quietMs >= STALL_MS) out.set('progressing', `nothing has moved for ${duration(f.quietMs)}`);
  // Resting means idle with no active Fleet run (CONTEXT.md).
  if (active) out.set('resting', 'a Fleet run is active');
  else if (f.anyWorking) out.set('resting', 'an agent is working');
  if (!out.has('stalled')) {
    if (f.anyWorking) out.set('stalled', 'an agent is working');
    else if (f.quietMs < STALL_MS) out.set('stalled', `it moved ${duration(f.quietMs)} ago`);
  }
  return out;
}

/** A fact that decides the Verdict outright, or null. */
export function decidingFact(f: DigestFacts): Decision | null {
  if (f.needsYou) return { verdict: 'needs-you', confidence: 1, source: 'fact', fact: blockedFact(f) };
  if (f.terminalTag) return { verdict: 'run-done', confidence: 1, source: 'fact', fact: `the tab label shows ${f.terminalTag}` };
  return null;
}

/** Facts only, for when Laya can't run. */
export function factsOnly(f: DigestFacts): Decision {
  const decided = decidingFact(f);
  if (decided) return decided;
  const note = 'Laya unavailable';
  if (f.anyWorking) return { verdict: 'progressing', confidence: 1, source: 'fact', fact: `${note}; an agent is working` };
  if (hasActiveRun(f)) {
    return f.quietMs >= STALL_MS
      ? { verdict: 'stalled', confidence: 1, source: 'fact', fact: `${note}; the Fleet run hasn't moved for ${duration(f.quietMs)}` }
      : { verdict: 'progressing', confidence: 1, source: 'fact', fact: `${note}; the Fleet run moved ${duration(f.quietMs)} ago` };
  }
  return { verdict: 'resting', confidence: 1, source: 'fact', fact: `${note}; no agent is working and there is no active Fleet run` };
}

/** The final Verdict: a deciding fact, else Laya's best answer among the Verdicts the facts leave open. */
export function decide(f: DigestFacts, laya: LayaAnswer | null): Decision {
  if (!laya) return factsOnly(f);
  const decided = decidingFact(f);
  if (decided) return decided;
  // Waiting on you is Needs-you even when nothing is blocked; Laya's typed "asking you" answer says so.
  if (!f.anyWorking && laya.asksYou >= ASKS_YOU) {
    return { verdict: 'needs-you', confidence: laya.asksYou, source: 'laya', fact: null };
  }

  const out = ruledOut(f);
  const open = (Object.entries(laya.probabilities) as [VerdictName, number][]).filter(([v]) => !out.has(v));
  const mass = open.reduce((n, [, p]) => n + p, 0);
  const [best, p] = open.sort((a, b) => b[1] - a[1])[0]!;
  const confidence = mass > 0 ? p / mass : 0;
  if (best === laya.verdict) {
    // Laya's own top answer stands. What was ruled out is still named: it raised the confidence.
    const reasons = [...new Set(out.values())];
    return { verdict: best, confidence, source: 'laya', fact: reasons.length ? `ruled out: ${[...out.keys()].join(', ')} (${reasons.join('; ')})` : null };
  }
  return {
    verdict: best,
    confidence,
    source: 'fact',
    fact: `not ${laya.verdict}: ${out.get(laya.verdict)}`,
  };
}
