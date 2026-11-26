import type { AttentionItem, AttentionNotification } from '@shephrd/shared';

/**
 * Turns the "Needs you" feed into one notification per new card. `attention.ts` re-publishes a Workspace's whole list
 * whenever anything in it changes (a summary rewritten, a PR's checks), so this keeps, per Workspace, the card ids it
 * has already seen and notifies only for ids it hasn't:
 *
 * - The first list a Workspace publishes after the server starts is taken as it is, silently: those cards already
 *   existed (the server restarted, or the app reconnected), and notifying for them would be a burst of old news.
 * - A card that goes away and comes back within `graceMs` (a blocked card hidden while its Session briefly works, a
 *   list rebuilt mid-refresh) is the same card, not a new one.
 * - A snoozed card (the event's `snoozed`) is forgotten while it sleeps, and notifies once when it wakes; one you
 *   unsnoozed yourself (`quiet`) comes back without a notification.
 * - A grouped answer card (`group`) counts each answer in it as its own card, by the answer's own id, so folding or
 *   unfolding answers never notifies twice and every new answer notifies once.
 */

/** How long a card that left the list still counts as seen. */
export const NOTIFY_GRACE_MS = 3 * 60_000;

type Seen = { present: Set<string>; gone: Map<string, number> };

export class Notifier {
  private seen = new Map<string, Seen>();
  private now: () => number;
  private graceMs: number;

  constructor(opts: { now?: () => number; graceMs?: number } = {}) {
    this.now = opts.now ?? Date.now;
    this.graceMs = opts.graceMs ?? NOTIFY_GRACE_MS;
  }

  /** A Workspace's new visible list (`attention` event): the notifications for its cards that are new. */
  observe(workspaceId: string, items: AttentionItem[], extra: { snoozed?: AttentionItem[]; quiet?: string[] } = {}): AttentionNotification[] {
    const cards = items.flatMap(cardsOf);
    const ids = new Set(cards.map((c) => c.cardId));
    const at = this.now();
    const prev = this.seen.get(workspaceId);
    if (!prev) {
      this.seen.set(workspaceId, { present: ids, gone: new Map() });
      return [];
    }
    // A snoozed card is forgotten, so it notifies once when it wakes (however soon). One you unsnoozed yourself
    // (`quiet`) comes back silently.
    for (const c of (extra.snoozed ?? []).flatMap(cardsOf)) {
      prev.present.delete(c.cardId);
      prev.gone.delete(c.cardId);
    }
    for (const id of extra.quiet ?? []) prev.present.add(id);
    for (const [id, goneAt] of prev.gone) if (at - goneAt >= this.graceMs) prev.gone.delete(id);
    const out: AttentionNotification[] = [];
    const notified = new Set<string>();
    for (const c of cards) {
      if (prev.present.has(c.cardId) || prev.gone.has(c.cardId) || notified.has(c.cardId)) continue;
      notified.add(c.cardId);
      out.push(c);
    }
    for (const id of prev.present) if (!ids.has(id)) prev.gone.set(id, at);
    for (const id of ids) prev.gone.delete(id);
    prev.present = ids;
    return out;
  }
}

const LABEL: Record<AttentionItem['kind'], string> = {
  approval: 'Approval',
  blocked: 'Blocked',
  pr: 'PR ready',
  done: 'Done',
  plan: 'Plan to approve',
  ops: 'Ops done',
  answer: 'Answer',
  system: 'This Mac',
  report: 'Feedback',
};

/** The kind as the notification's title starts with it. A chat `ask_decision` card is a decision, not a tool approval. */
export function kindLabel(item: Pick<AttentionItem, 'kind' | 'chat' | 'secret'>): string {
  // An agent's `request_secret`: the push says which key, never anything about its value (there is none on the card).
  if (item.secret) return 'Secret';
  if (item.kind === 'approval' && item.chat?.kind === 'decision') return 'Decision';
  return LABEL[item.kind] ?? 'Needs you';
}

function oneLine(s: string | null | undefined, max: number): string {
  const line = (s ?? '').replace(/\s+/g, ' ').trim();
  return line.length > max ? `${line.slice(0, max - 1).trimEnd()}…` : line;
}

/** The notifications one card stands for: itself, or each answer folded into it. */
export function cardsOf(item: AttentionItem): AttentionNotification[] {
  const base = { workspaceId: item.workspaceId, kind: item.kind, orchestratorId: item.orchestratorId };
  if (item.group?.length) {
    return item.group.map((g) => ({
      ...base,
      cardId: g.id,
      title: `${kindLabel(item)} · ${oneLine(g.chat?.question || g.title, 80)}`,
      body: oneLine(g.summary || g.title, 180),
      at: g.at,
    }));
  }
  const subject = oneLine(item.chat?.question || item.title, 80);
  return [
    {
      ...base,
      cardId: item.id,
      title: subject ? `${kindLabel(item)} · ${subject}` : kindLabel(item),
      // The card's short headline (card-text.ts) when it has one: the push reads like the card.
      body: oneLine(item.headline || item.summary || item.title, 180),
      at: item.at,
    },
  ];
}
