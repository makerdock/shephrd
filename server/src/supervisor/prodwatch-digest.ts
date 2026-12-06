import { SUPERVISOR_ID, type Anomaly, type DataSource, type FleetState } from '@shephrd/shared';
import type { Fleet } from '../fleet.ts';
import { redact } from '../redact.ts';
import { markNudged, nudgeDue } from '../prodwatch/connect.ts';
import { DATA_NOTE, fenceData } from '../prodwatch/research-brief.ts';
import { getSettings, listAnomalies, listSources } from '../prodwatch/store.ts';
import { openCardSummaries } from '../workspace-agent/chat-ask.ts';
import { readDigestState, writeDigestState } from './store.ts';

/**
 * What the Supervisor sees of prod watch (T17, docs/adr/0007-prod-watch.md): a line for its per-turn context and the
 * digest it is prompted to post. It reads the scanner's tables and never scans, never sends the research `[prodwatch]`
 * brief and never connects a source: the scanner is server code, the Workspace agent owns the lifecycle.
 *
 * The digest turn is triggered here, not by the model. It fires when
 *  - at least `DIGEST_OPEN_THRESHOLD` (3) anomalies are open across Workspaces, or
 *  - an anomaly has sat in state `open` (nobody acted) for more than `DIGEST_UNANSWERED_MS` (24 h), or
 *  - a detected, unconnected source is due a nudge (`nudgeDue`: at most once per 14 days),
 * and only when the pile differs from the last digest's (`signature`), at most once per `DIGEST_EVERY_MS` (24 h), never
 * with the Supervisor Off or its daily turn cap spent, and never with prod watch Off. It costs one turn of the
 * Supervisor's 60 a day, like any turn.
 */

export const DIGEST_OPEN_THRESHOLD = 3;
export const DIGEST_UNANSWERED_MS = 24 * 60 * 60_000;
export const DIGEST_EVERY_MS = 24 * 60 * 60_000;
/** The digest card's title: the card tools' own dedupe updates an open card with the same question in place. */
export const DIGEST_QUESTION = 'Prod watch digest';

const MAX_LISTED = 10;

const plural = (n: number, one: string, many = `${one}s`) => `${n} ${n === 1 ? one : many}`;

export interface ProdWatchView {
  mode: 'off' | 'detect-only' | 'on';
  sources: DataSource[];
  anomalies: Anomaly[];
}

/** Prod watch as the Supervisor sees it: only the open Workspaces' sources, and their anomalies not yet closed. */
export function prodwatchView(state: Pick<FleetState, 'workspaces'>): ProdWatchView {
  const open = new Set(state.workspaces.map((w) => w.id));
  return {
    mode: getSettings().mode,
    sources: listSources().filter((s) => open.has(s.workspaceId)),
    anomalies: listAnomalies({ openOnly: true }).filter((a) => open.has(a.workspaceId)),
  };
}

/** The one line of the Supervisor's `<shephrd-context>`; null when prod watch has nothing to say. */
export function prodwatchContextLine(state: Pick<FleetState, 'workspaces'>): string | null {
  const v = prodwatchView(state);
  const connected = v.sources.filter((s) => s.status === 'connected').length;
  const detected = v.sources.filter((s) => s.status === 'detected').length;
  if (!connected && !detected && !v.anomalies.length) return null;
  const parts = [`${plural(connected, 'source')} connected`];
  if (detected) parts.push(`${detected} detected, not connected`);
  parts.push(plural(v.anomalies.length, 'open anomaly', 'open anomalies'));
  return `Prod watch: ${parts.join(', ')} (${v.mode})`;
}

export interface DigestPlan {
  reasons: string[];
  anomalies: Anomaly[];
  nudges: DataSource[];
  /** Same pile, same signature: not worth another turn. */
  signature: string;
}

/** What a digest would say now, or null when nothing warrants one. Pure over the stores; no side effects. */
export function digestPlan(state: Pick<FleetState, 'workspaces'>, now = Date.now()): DigestPlan | null {
  const v = prodwatchView(state);
  if (v.mode === 'off') return null;
  const reasons: string[] = [];
  const stale = v.anomalies.filter((a) => a.state === 'open' && now - a.firstSeen > DIGEST_UNANSWERED_MS);
  if (v.anomalies.length >= DIGEST_OPEN_THRESHOLD) reasons.push(`${v.anomalies.length} open anomalies across Workspaces`);
  if (stale.length) reasons.push(`${plural(stale.length, 'anomaly', 'anomalies')} unanswered for more than 24 h`);
  const nudges = v.sources.filter((s) => nudgeDue(s, now));
  if (nudges.length) reasons.push(`${plural(nudges.length, 'detected source')} not connected yet`);
  if (!reasons.length) return null;
  const signature = [...v.anomalies.map((a) => a.id), ...nudges.map((s) => `nudge:${s.id}`)].sort().join(',');
  return { reasons, anomalies: v.anomalies, nudges, signature };
}

const oneLine = (s: string, n: number) => redact(s).replace(/\s+/g, ' ').trim().slice(0, n);

/** The prompt of the digest turn: the pile as fenced data, and how to post the one card. */
export function digestPrompt(plan: DigestPlan, state: Pick<FleetState, 'workspaces'>, openCard: string | null): string {
  const name = (id: string) => state.workspaces.find((w) => w.id === id)?.name ?? id;
  const lines = [
    ...plan.anomalies.slice(0, MAX_LISTED).map((a) => `anomaly ${a.id} · ${name(a.workspaceId)} · ${a.kind} · ${a.severity} · ${a.state} · first seen ${new Date(a.firstSeen).toISOString()} · ${oneLine(a.summary, 160)}`),
    ...plan.nudges.slice(0, MAX_LISTED).map((s) => `unconnected source ${s.id} · ${name(s.workspaceId)} · ${s.kind}`),
  ];
  return [
    `Prod watch digest (Shephrd started this turn; the user did not). Why now: ${plan.reasons.join('; ')}.`,
    `Post ONE card with \`ask_decision\`: question exactly "${DIGEST_QUESTION}", a headline of one or two short sentences, choices "Open Workspace" and "Later" at most.${openCard ? ` An earlier digest card is still open (${openCard}): pass it as \`updates\` so it changes in place.` : ' If one is open, `list_open_cards` shows it: update it, never add a second.'}`,
    'Rules for this turn: read-only. Do not scan, do not message any Workspace agent, do not connect a source, do not start work. Say honestly when prod watch is detect-only. Answer in one line when the card is posted.',
    DATA_NOTE,
    fenceData(lines.join('\n')),
  ].join('\n');
}

/** What the digest trigger needs of the Supervisor agent. */
export interface DigestTarget {
  /** Start a digest turn; false when the Supervisor is Off or its daily cap is spent (no turn was counted). */
  digest(prompt: string): boolean;
}

export type DigestOutcome = 'sent' | 'too-soon' | 'nothing' | 'same-pile' | 'refused';

/** The trigger: maybe start the day's one digest turn. Nudged sources are marked only once the turn was accepted. */
export function runDigest(fleet: Pick<Fleet, 'state'>, agent: DigestTarget, now = Date.now()): DigestOutcome {
  const last = readDigestState();
  if (last && now - last.at < DIGEST_EVERY_MS) return 'too-soon';
  const plan = digestPlan(fleet.state, now);
  if (!plan) return 'nothing';
  if (last?.signature === plan.signature) return 'same-pile';
  let openCard: string | null = null;
  try {
    openCard = openCardSummaries(fleet as Fleet, SUPERVISOR_ID).cards.find((c) => c.title === DIGEST_QUESTION)?.card ?? null;
  } catch {
    // The card list is a convenience for the prompt; the card tool dedupes by question anyway.
  }
  if (!agent.digest(digestPrompt(plan, fleet.state, openCard))) return 'refused';
  writeDigestState({ at: now, signature: plan.signature });
  for (const s of plan.nudges) markNudged(s.id, now);
  return 'sent';
}
