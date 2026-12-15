import crypto from 'node:crypto';
import type { Request, Response } from 'express';
import { SUPERVISOR_ID } from '@shephrd/shared';
import type { AttentionItem, AttentionSummary, AttentionSummaryItem, AttentionVerb, ServerEvent } from '@shephrd/shared';
import { redact } from '../redact.ts';

/**
 * `GET /api/attention/summary`: everything waiting on the user across Workspaces in one answer, for the phone and Mac
 * widgets. Never a second source of truth: it reads the same lists the app's badge adds up (each Workspace's
 * `Attention.list`, the idea cards, the Supervisor's cards), so `total` is the badge by construction. Only a cut-down
 * projection leaves: a redacted title of at most 80 characters, never a summary, media, secret or prompt text.
 */

export const MAX_ITEMS = 12;
export const TITLE_MAX = 80;

/** The scope the idea cards are published under (`ideas/pipeline.ts` `IDEAS_ATTENTION_SCOPE`). */
const IDEAS_SCOPE = 'ideas';

export interface SummarySources {
  /** The open Workspaces (`fleet.state.workspaces`). */
  workspaces(): { id: string; name: string }[];
  /** A scope's visible cards: a Workspace id or `supervisor` (`Attention.list`). */
  list(scope: string): AttentionItem[];
  /** The open idea cards. */
  ideas(): AttentionItem[];
}

const oneLine = (s: string) => s.replace(/\s+/g, ' ').trim();

/** Redact, flatten to one line, then cut to `max` code points (never inside a surrogate pair), with an ellipsis. */
export function summaryTitle(title: string, max = TITLE_MAX): string {
  const chars = [...oneLine(redact(title))];
  return chars.length > max ? `${chars.slice(0, max - 1).join('').trimEnd()}…` : chars.join('');
}

/** The one word the widget shows for what the user does on a card. */
export function verbOf(i: AttentionItem): AttentionVerb {
  if (i.kind === 'pr') return i.actions.includes('merge') ? 'merge' : 'review';
  if (i.kind === 'plan' || i.kind === 'ops') return 'review';
  if (i.kind === 'approval' || i.kind === 'blocked') return 'answer';
  return 'read';
}

function project(i: AttentionItem, workspaceName: string): AttentionSummaryItem {
  return {
    id: i.id,
    workspaceId: i.workspaceId,
    workspaceName: summaryTitle(workspaceName),
    kind: i.kind,
    verb: verbOf(i),
    title: summaryTitle(i.title),
    at: i.at,
    ...(i.actions.includes('acknowledge') ? { quick: { decision: 'acknowledge' as const } } : {}),
  };
}

export function buildAttentionSummary(src: SummarySources, now: number): AttentionSummary {
  const scopes: { id: string; name: string; cards: AttentionItem[] }[] = [
    ...src.workspaces().map((w) => ({ id: w.id, name: w.name, cards: src.list(w.id) })),
    { id: IDEAS_SCOPE, name: 'Ideas', cards: src.ideas() },
    { id: SUPERVISOR_ID, name: 'Supervisor', cards: src.list(SUPERVISOR_ID) },
  ];
  const named = scopes.flatMap((s) => s.cards.map((c) => ({ c, name: s.name })));
  const workspaces = scopes
    .filter((s) => s.cards.length)
    .map((s) => ({ id: s.id, name: s.name, count: s.cards.length, newestAt: Math.max(...s.cards.map((c) => c.at)) }))
    .sort((a, b) => b.newestAt - a.newestAt);
  const items = named
    .sort((a, b) => b.c.at - a.c.at)
    .slice(0, MAX_ITEMS)
    .map(({ c, name }) => project(c, name));
  return { generatedAt: now, total: named.length, workspaces, items };
}

/** A strong ETag over the answer without `generatedAt`, so an unchanged list stays a 304. */
export function summaryEtag(s: AttentionSummary): string {
  const { generatedAt: _at, ...rest } = s;
  return `"${crypto.createHash('sha256').update(JSON.stringify(rest)).digest('hex').slice(0, 32)}"`;
}

/** Answer the request: 304 when `If-None-Match` already names this answer, else the JSON with its ETag. */
export function serveSummary(req: Request, res: Response, src: SummarySources, now = Date.now()) {
  const summary = buildAttentionSummary(src, now);
  const etag = summaryEtag(summary);
  res.setHeader('ETag', etag);
  res.setHeader('Cache-Control', 'no-cache');
  const sent = String(req.headers['if-none-match'] ?? '');
  if (sent && sent.split(',').some((t) => t.trim().replace(/^W\//, '') === etag)) return void res.status(304).end();
  res.json(summary);
}

/**
 * The idea cards as the apps get them: the pipeline publishes them as `attention` events under the Ideas scope (it
 * lives in the Ideas router), so keep the latest list. `GET /attention/ideas` serves that same list.
 */
export function trackIdeaCards(fleet: { on(event: 'event', fn: (ev: ServerEvent) => void): unknown }): () => AttentionItem[] {
  let cards: AttentionItem[] = [];
  fleet.on('event', (ev) => {
    if (ev.type === 'attention' && ev.workspaceId === IDEAS_SCOPE) cards = ev.items;
  });
  return () => cards;
}
