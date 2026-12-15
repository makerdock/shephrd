import type { TriageDecision, WorkKind } from '@shephrd/shared';
import { askHaiku } from './cheap-model.ts';

/**
 * Intake triage: one decision per request, taken before any Session is spawned, recorded on the ledger request
 * (`RequestRecord.triage`) so routing is visible and testable.
 *
 * - `direct`: small, cosmetic or single-surface (a copy tweak, a one-file fix, a style change) → one Session.
 * - `planned`: non-trivial, multi-part or ambiguous → fleet-planner first; nothing executes until the plan is approved.
 *
 * A cheap model call decides (`askHaiku`); when it throws, times out or answers something unparseable, the
 * deterministic `heuristicTriage` decides instead, so intake never blocks on a model. The heuristic errs toward
 * `planned`: a wasted plan costs minutes, an under-planned feature costs a rework.
 */

export type Ask = (prompt: string, model?: string, opts?: { signal?: AbortSignal }) => Promise<string>;

export interface TriageInput {
  requestId: string;
  /** The request in the user's words. */
  text: string;
  /** The refined prompt the Session would get. */
  prompt?: string | null;
  kind?: WorkKind;
}

/** The longest the model gets; a slow call falls back rather than holding up the spawn. */
export const TRIAGE_TIMEOUT_MS = 8000;

const SMALL = /\b(typo|copy|wording|rename|label|colou?r|padding|margin|spacing|font|icon|tooltip|text|string|one[- ]line|single file|one file|tweak|cosmetic|style|css|bump|readme|docs?)\b/i;
const BIG = /\b(feature|implement|build|design|architecture|refactor|migrat\w+|redesign|rewrite|integrat\w+|support for|across|system|pipeline|workflow|multi\w*|several|each of|all of|end[- ]to[- ]end|api and|and also|schema|new (route|endpoint|screen|view|page|plugin|service))\b/i;
const AMBIGUOUS = /\b(maybe|somehow|figure out|not sure|investigate|explore|options|decide|or something|tbd|whatever)\b|\?/i;

/**
 * The deterministic fallback. Planned when the request names several parts (a list, "and"-joined asks), is long, reads
 * as ambiguous, or mentions a big-change word without a small-change word; direct otherwise.
 */
export function heuristicTriage(i: TriageInput): Pick<TriageDecision, 'class' | 'reason'> {
  const text = `${i.text}\n${i.prompt ?? ''}`;
  const head = i.text.trim();
  const items = (text.match(/^\s*(?:[-*]|\d+[.)])\s+\S/gm) ?? []).length;
  if (items >= 3) return { class: 'planned', reason: `lists ${items} separate parts` };
  if (AMBIGUOUS.test(head)) return { class: 'planned', reason: 'reads as ambiguous or open-ended' };
  if (head.length > 400 || text.length > 1500) return { class: 'planned', reason: 'long, multi-part request' };
  if (BIG.test(head)) return { class: 'planned', reason: 'names a non-trivial change (feature, refactor, integration…)' };
  if (i.kind === 'feature' && !SMALL.test(head) && head.length > 160) return { class: 'planned', reason: 'a feature with no sign of being small' };
  if (SMALL.test(head)) return { class: 'direct', reason: 'a small, single-surface change' };
  return head.length <= 160 ? { class: 'direct', reason: 'short and specific' } : { class: 'planned', reason: 'no sign of being small' };
}

export function triagePrompt(i: TriageInput): string {
  return [
    'Classify this software request for routing. Answer with ONE line of JSON, no other text: {"class":"direct"|"planned","reason":"<=15 words"}.',
    'direct = small, cosmetic or single-surface (copy tweak, one-file fix, style change): one agent can do it straight away.',
    'planned = non-trivial, multi-part, cross-cutting or ambiguous: a plan must be written first.',
    `Type: ${i.kind ?? 'feature'}`,
    `Request: ${i.text.slice(0, 1200)}`,
    ...(i.prompt ? [`Details: ${i.prompt.slice(0, 1500)}`] : []),
  ].join('\n');
}

/** The model's one-line JSON answer, or null when it isn't one. */
export function parseTriage(reply: string): Pick<TriageDecision, 'class' | 'reason'> | null {
  const m = reply.match(/\{[^{}]*\}/);
  if (!m) return null;
  try {
    const j = JSON.parse(m[0]) as { class?: unknown; reason?: unknown };
    if (j.class !== 'direct' && j.class !== 'planned') return null;
    return { class: j.class, reason: typeof j.reason === 'string' && j.reason.trim() ? j.reason.trim().slice(0, 200) : 'model decision' };
  } catch {
    return null;
  }
}

/** Triage one request: the cheap model, else the heuristic. Never throws. */
export async function triageRequest(i: TriageInput, ask: Ask = askHaiku, now = Date.now(), timeoutMs = TRIAGE_TIMEOUT_MS): Promise<TriageDecision> {
  const base = { requestId: i.requestId, at: now };
  const ac = new AbortController();
  const timer = setTimeout(() => ac.abort(), timeoutMs);
  try {
    const parsed = parseTriage(await ask(triagePrompt(i), 'haiku', { signal: ac.signal }));
    if (parsed) return { ...base, ...parsed, source: 'model' };
  } catch {
    // model unavailable, aborted or failed: the heuristic decides
  } finally {
    clearTimeout(timer);
  }
  return { ...base, ...heuristicTriage(i), source: 'heuristic' };
}
