import type { AttentionItem, CardDedupeResult, ChatRef, RequestRecord } from '@shephrd/shared';
import { norm } from './chat-cards.ts';

/**
 * Needs-you cards that would pile up as near-duplicates: one merge card for #152, another for #153, then a combined one;
 * a Session's own card plus the Workspace agent's card about the same PR. Before an agent's card is created
 * (`ask_decision`, `report_to_workspace` with `choices` or `delivered`), the server compares it with the open cards and
 * picks one outcome, so this never depends on each agent remembering to look:
 *
 * - **Same question, same work** → the open decision is updated in place (new question, headline, context, choices).
 *   Only a decision asked in the same chat is updated: its pick must still reach the agent that asked.
 * - **The new card covers the old one** (its PRs are a strict superset: #152 + #153 + #154 vs #152) or is the same work
 *   asked from another chat → the old card is dismissed, kept in the Cleared history as "superseded by …".
 * - **Unrelated** → created as usual. Cards that are related but not the same question are listed back (`related`), so
 *   the agent can pass them as `supersedes` itself.
 *
 * Related means: the same request id, the same Session or branch, overlapping PRs, or, as a last resort, a cheap word
 * overlap on the question (`similarity`). An agent may also say it outright: `updates: <card>` / `supersedes: [cards]`.
 *
 * What never goes this way: a live prompt (`blocked`, a hook prompt), a secret request, a tool approval, an answer card
 * (the user's own "Got it"), a PR card (folded by `attention.ts` when a decision carries its PR). A delivered plan/ops
 * card goes only when an agent names it in `supersedes`. A decision the user already answered is never touched: its
 * pick stands, and the agent is told (`answered`).
 *
 * Pure: `attention.ts` / `chat-ask.ts` gather the facts and apply the plan.
 */

/** What is compared, for the new card and each open one. */
export interface CardFacts {
  /** The card id: `ask:<req>`, `outcome:<req>`, `done:…`, `pr:<url>`; `''` for the card about to be made. */
  card: string;
  /** `decision` for a chat decision (`ask:`); otherwise the card's kind. */
  kind: 'decision' | AttentionItem['kind'];
  title: string;
  requestId: string | null;
  /** The question or title, the text compared. */
  text: string;
  /** PRs as `owner/repo#n` (lowercase) or `#n` when the repo is unknown. */
  prs: string[];
  /** Session / Project tab ids it is about. */
  sessions: string[];
  /** Their branches. */
  branches: string[];
  /** The chat it was asked in (a decision's anchor pane), else null. */
  asker: string | null;
  at: number;
  /** A decision the user already picked on: never updated or superseded. */
  chosen?: string | null;
  /**
   * A card only the server may change (a taught skill's approval, taught-skills/approval.ts): no agent's card updates,
   * supersedes or covers it, by name or by rule, so what the user approves is what the server wrote.
   */
  locked?: boolean;
}

export interface Explicit {
  updates?: string | null;
  supersedes?: readonly string[] | null;
}

export interface CardPlan {
  /** The open decision to update in place, if any. */
  update: CardFacts | null;
  supersede: { card: CardFacts; why: string }[];
  related: { card: CardFacts; why: string[] }[];
  answered: CardFacts[];
  notes: string[];
}

/** Words that say nothing about the work. */
const STOP = new Set(
  'the a an and or but to of in on for at by with from is are be was it its this that these those we you i me my our your should shall can could would will do does did not no yes now then than so as if into about pr prs please want ok okay up'.split(' '),
);

/** The words compared: lowercase, no PR numbers (those are compared as PRs), no stop words. */
export function words(text: string): Set<string> {
  return new Set(
    norm(text)
      .split(' ')
      .filter((w) => w && !w.startsWith('#') && !/^\d+$/.test(w) && !STOP.has(w)),
  );
}

/** Jaccard overlap of the two texts' words, 0–1. Empty on either side is 0. */
export function similarity(a: string, b: string): number {
  const x = words(a);
  const y = words(b);
  if (!x.size || !y.size) return 0;
  let both = 0;
  for (const w of x) if (y.has(w)) both++;
  return both / (x.size + y.size - both);
}

const PR_URL = /github\.com\/([\w.-]+)\/([\w.-]+)\/pull\/(\d+)/i;

/** `https://github.com/o/r/pull/12` → `o/r#12`; anything else null. */
export function prKey(url: string | null | undefined): string | null {
  const m = url ? PR_URL.exec(url) : null;
  return m ? `${m[1]}/${m[2]}#${m[3]}`.toLowerCase() : null;
}

/** The PR keys of a card's refs (and its own PR). */
export function prKeys(refs: readonly ChatRef[] | null | undefined, extra: readonly (string | null | undefined)[] = []): string[] {
  const out = new Set<string>();
  for (const r of refs ?? []) if (r.kind === 'pr') {
    const k = prKey(r.url);
    if (k) out.add(k);
  }
  for (const u of extra) {
    const k = prKey(u);
    if (k) out.add(k);
  }
  return [...out].sort();
}

/** `#152` for a key. */
export const prLabel = (key: string) => `#${key.split('#').pop()}`;

/** Thresholds, exported for the tests. */
export const TEXT_RELATED = 0.5;
export const SAME_SESSION_SAME = 0.5;
export const TEXT_ONLY_SAME = 0.8;
export const SAME_PRS_SAME = 0.25;

/** Kinds an automatic rule may dismiss. */
const AUTO_SUPERSEDE: ReadonlySet<CardFacts['kind']> = new Set(['decision', 'done']);
/** Kinds an agent may name in `supersedes`: those, plus a delivered plan / ops card. */
const EXPLICIT_SUPERSEDE: ReadonlySet<CardFacts['kind']> = new Set(['decision', 'done', 'plan', 'ops']);

/** Whether an agent may pass this card as `updates` / `supersedes`. */
export function replaceable(card: Pick<CardFacts, 'kind' | 'card' | 'locked'>): boolean {
  return !card.locked && EXPLICIT_SUPERSEDE.has(card.kind) && !card.card.startsWith('approval:');
}

const overlap = (a: readonly string[], b: readonly string[]) => a.some((x) => b.includes(x));
const covers = (a: readonly string[], b: readonly string[]) => b.length > 0 && a.length > b.length && b.every((x) => a.includes(x));
const sameSet = (a: readonly string[], b: readonly string[]) => a.length > 0 && a.length === b.length && a.every((x) => b.includes(x));

/**
 * Why `c` is related to the new card `n` (empty: unrelated), and whether it is the same work (same question) or
 * covered by it.
 */
export function compare(n: CardFacts, c: CardFacts): { why: string[]; same: boolean; covered: boolean } {
  const why: string[] = [];
  if (n.requestId && n.requestId === c.requestId) why.push('same request');
  if (overlap(n.sessions, c.sessions) || overlap(n.branches, c.branches)) why.push('same Session');
  const sharedPrs = overlap(n.prs, c.prs);
  if (sharedPrs) why.push(`same PR ${n.prs.filter((p) => c.prs.includes(p)).map(prLabel).join(', ')}`);
  const sim = similarity(n.text, c.text);
  // Both name PRs and none are shared: different work, however the words look ("Merge #12?" vs "Merge #40?").
  const disjointPrs = n.prs.length > 0 && c.prs.length > 0 && !sharedPrs;
  // Both name PRs, and not the same ones (#152 + #153 vs #153 + #154): never the same question.
  const otherPrs = n.prs.length > 0 && c.prs.length > 0 && !sameSet(n.prs, c.prs);
  const sameQuestion = !!n.text && norm(n.text) === norm(c.text);
  if (sameQuestion) why.push('same question');
  else if (sim >= TEXT_RELATED && !disjointPrs) why.push('similar question');
  const covered = covers(n.prs, c.prs);
  const same =
    !otherPrs &&
    !covered &&
    (sameQuestion ||
      (sameSet(n.prs, c.prs) && (sim >= SAME_PRS_SAME || c.kind === 'done')) ||
      ((why.includes('same request') || why.includes('same Session')) && sim >= SAME_SESSION_SAME) ||
      (sim >= TEXT_ONLY_SAME && (n.prs.length === 0) === (c.prs.length === 0)));
  return { why, same, covered };
}

/**
 * The plan for a new card `n` against the open cards (and recently answered decisions) of its Workspace.
 * `canUpdate`: the new card is a decision (a delivered outcome has its own card per request and never updates another).
 */
export function planCard(n: CardFacts, open: readonly CardFacts[], explicit: Explicit = {}, canUpdate = n.kind === 'decision'): CardPlan {
  const plan: CardPlan = { update: null, supersede: [], related: [], answered: [], notes: [] };
  const byId = new Map(open.map((c) => [c.card, c]));
  const taken = new Set<string>();
  const supersede = (c: CardFacts, why: string) => {
    if (taken.has(c.card)) return;
    taken.add(c.card);
    plan.supersede.push({ card: c, why });
  };

  // What the agent asked for, first.
  if (explicit.updates) {
    const c = byId.get(explicit.updates);
    if (!c) plan.notes.push(`${explicit.updates} is not an open card; created a new one instead.`);
    else if (c.locked) {
      plan.notes.push(`${c.card} is a skill approval only the user can answer; it can't be updated, so this is a new card beside it.`);
      taken.add(c.card);
    } else if (c.chosen) {
      plan.notes.push(`${c.card} was already answered (${c.chosen}); its pick stands, so this is a new card.`);
      plan.answered.push(c);
      taken.add(c.card);
    } else if (!canUpdate || c.kind !== 'decision') {
      if (replaceable(c)) {
        supersede(c, 'named in updates');
        plan.notes.push(`${c.card} is not a decision this card can update in place; it was superseded instead.`);
      } else plan.notes.push(`${c.card} can't be replaced (a live prompt, a PR card or an answer); created a new card beside it.`);
    } else if (c.asker !== n.asker) {
      supersede(c, 'named in updates');
      plan.notes.push(`${c.card} was asked in another chat, so its pick would go there; superseded it instead of updating it.`);
    } else {
      plan.update = c;
      taken.add(c.card);
    }
  }
  for (const id of explicit.supersedes ?? []) {
    const c = byId.get(id);
    if (!c) plan.notes.push(`${id} is not an open card; nothing to supersede.`);
    else if (c.locked) plan.notes.push(`${c.card} is a skill approval only the user can answer; it can't be superseded.`);
    else if (c.chosen) {
      plan.notes.push(`${c.card} was already answered (${c.chosen}); left as it is.`);
      if (!plan.answered.includes(c)) plan.answered.push(c);
      taken.add(c.card);
    } else if (!replaceable(c)) plan.notes.push(`${c.card} can't be superseded (a live prompt, a PR card or an answer).`);
    else if (c !== plan.update) supersede(c, 'named in supersedes');
  }

  // Then the rules, newest open card first, so the update goes to the latest ask.
  // A locked card is never compared: no rule updates, supersedes or lists it.
  const rest = open.filter((c) => !taken.has(c.card) && c.card !== n.card && !c.locked).sort((a, b) => b.at - a.at);
  for (const c of rest) {
    const { why, same, covered } = compare(n, c);
    if (!why.length) continue;
    if (c.chosen) {
      if (same || covered || why.some((w) => w.startsWith('same PR'))) plan.answered.push(c);
      continue;
    }
    if (covered && AUTO_SUPERSEDE.has(c.kind)) supersede(c, `covered: ${c.prs.map(prLabel).join(', ')} is part of ${n.prs.map(prLabel).join(', ')}`);
    else if (same && canUpdate && !plan.update && !explicit.updates && c.kind === 'decision' && c.asker === n.asker) plan.update = c;
    else if (same && AUTO_SUPERSEDE.has(c.kind)) supersede(c, c.kind === 'decision' && c.asker !== n.asker ? 'same question, asked in another chat' : 'same question');
    else plan.related.push({ card: c, why });
  }
  return plan;
}

/** The tool result's shape (`CardDedupeResult`) for a plan carried out on `card`. */
export function dedupeResult(plan: CardPlan, card: string): CardDedupeResult {
  const outcome = plan.update ? 'updated' : 'created';
  const parts = [`${outcome} card ${card}`];
  if (plan.supersede.length) parts.push(`superseded ${plan.supersede.map((s) => s.card.card).join(', ')}`);
  if (plan.answered.length) parts.push(`already answered: ${plan.answered.map((a) => `${a.card} (${a.chosen})`).join(', ')}; act on that pick rather than asking again`);
  if (plan.related.length) parts.push(`related, left open: ${plan.related.map((r) => r.card.card).join(', ')} (pass them as supersedes if this card covers them)`);
  return {
    outcome,
    card,
    superseded: plan.supersede.map((s) => ({ card: s.card.card, title: s.card.title, why: s.why })),
    related: plan.related.map((r) => ({ card: r.card.card, title: r.card.title, why: r.why })),
    answered: plan.answered.map((a) => ({ card: a.card, question: a.title, chosen: a.chosen ?? '' })),
    notes: plan.notes,
    result: parts.join('; '),
  };
}

// ---- Facts from what the server has ---------------------------------------------------------------

/** How long an answered decision still counts as "the user just answered this". */
export const ANSWERED_WINDOW_MS = 2 * 60 * 60_000;

/** A chat decision's facts (open, or answered: `chosen` is the picked label). */
export function decisionFacts(r: RequestRecord, branchOf: (orchestratorId: string) => string | null): CardFacts {
  const c = r.chat!;
  const sessions = [c.anchor.orchestratorId, ...c.refs.filter((x) => x.kind === 'session').map((x) => x.id)].filter((x): x is string => !!x);
  const chosen = c.chosen ? (c.choices?.find((x) => x.key === c.chosen)?.label ?? (c.chosen === 'reply' ? 'answered in their own words' : c.chosen)) : null;
  return {
    card: `ask:${r.id}`,
    kind: 'decision',
    title: c.question,
    requestId: r.id,
    text: c.question,
    prs: prKeys(c.refs),
    sessions: [...new Set(sessions)],
    branches: sessions.map(branchOf).filter((x): x is string => !!x),
    asker: c.anchor.paneId,
    at: c.anchor.at,
    chosen,
  };
}

/** An open card's facts (anything but a chat decision, which `decisionFacts` reads from the ledger). */
export function itemFacts(i: AttentionItem, sessionRequest: (orchestratorId: string) => string | null, branchOf: (orchestratorId: string) => string | null): CardFacts {
  const sessions = i.orchestratorId ? [i.orchestratorId] : [];
  return {
    card: i.id,
    kind: i.id.startsWith('ask:') ? 'decision' : i.kind,
    title: i.title,
    requestId: i.requestId ?? (i.orchestratorId ? sessionRequest(i.orchestratorId) : null),
    text: i.kind === 'done' ? (i.headline ?? i.title) : i.title,
    prs: prKeys(i.chat?.refs, [i.pr?.url]),
    sessions,
    branches: sessions.map(branchOf).filter((x): x is string => !!x),
    asker: i.chat?.anchor.paneId ?? null,
    at: i.at,
  };
}
