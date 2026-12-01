import type { AttentionItem, Orchestrator, RequestRecord } from '@shephrd/shared';

/**
 * Where a "Needs you" card's Open goes, checked against the live fleet every time the list is built or served, so a
 * card never names a tab or pane that is gone (opening one was a 404 on `/agents/:paneId/content` and
 * `/sessions/:id/chat`).
 *
 * - The card's tab is live: kept, with its pane when that pane is still one of the tab's (its Lead, a Worker, the pane
 *   holding a prompt), else the tab's Lead.
 * - The tab was closed and reopened (`closed_sessions.reopened_as`, followed as a chain): the reopened tab.
 * - Otherwise the newest live Session of the card's request (a Session reopened by other means, or a retry).
 * - Nothing live: no tab or pane, and `closedId` names the closed record so Open shows its transcript with Reopen.
 *
 * Pure: the fleet and the archive are passed in (`attention.ts` wires `fleet.orchestrators()`, `archive.ts`
 * `closedTab` and the ledger).
 */

export interface TargetSources {
  /** The live Project/Session tabs (and Workspace agent tabs) of the card's Workspace. */
  orchestrators: readonly Orchestrator[];
  /** A closed tab's record: the tab it came back as, if it was reopened. */
  closedTab: (tabId: string) => { closedId: string; reopenedAs: string | null } | null;
  request: (id: string) => RequestRecord | null;
}

export interface CardTarget {
  orchestratorId: string | null;
  paneId: string | null;
  closedId: string | null;
}

/** Every pane that belongs to a tab: its agents, its Workers, and the pane a captured prompt is waiting in. */
function panesOf(o: Orchestrator): Set<string> {
  const panes = new Set<string>([o.leadPaneId, ...o.agents.map((a) => a.paneId), ...o.spawned.map((w) => w.paneId)]);
  if (o.pendingPrompt) panes.add(o.pendingPrompt.paneId);
  return panes;
}

/** Follow a tab through closes and reopens to a live tab, or the closed record it ended at. */
export function follow(tabId: string, src: TargetSources): { live: Orchestrator | null; closedId: string | null } {
  const seen = new Set<string>();
  let id: string | null = tabId;
  let closedId: string | null = null;
  while (id && !seen.has(id)) {
    seen.add(id);
    const live = src.orchestrators.find((o) => o.id === id);
    if (live) return { live, closedId: null };
    const closed = src.closedTab(id);
    if (!closed) break;
    closedId = closed.closedId;
    id = closed.reopenedAs;
  }
  return { live: null, closedId };
}

/** The tab a card names, from its own ids or (for a chat card) the chat it was asked in. */
function namedTab(item: AttentionItem, src: TargetSources): string | null {
  if (item.orchestratorId) return item.orchestratorId;
  if (item.chat?.anchor.orchestratorId) return item.chat.anchor.orchestratorId;
  // A pane alone (a Worker's request_secret, an old card): the tab that has it.
  if (item.paneId) return src.orchestrators.find((o) => panesOf(o).has(item.paneId!))?.id ?? null;
  return null;
}

export function resolveTarget(item: AttentionItem, src: TargetSources): CardTarget {
  const named = namedTab(item, src);
  const req = item.requestId ? src.request(item.requestId) : null;
  // A chat card from the Workspace agent's own chat belongs to no Session, whatever its request says.
  const sessions = item.chat ? [] : [...(req?.sessions ?? [])].reverse().map((s) => s.orchestratorId);
  if (!named && !sessions.length) return { orchestratorId: null, paneId: null, closedId: null };
  let closedId: string | null = null;
  for (const tab of named ? [named, ...sessions.filter((s) => s !== named)] : sessions) {
    const hit = follow(tab, src);
    if (hit.live) {
      const o = hit.live;
      const samePane = o.id === item.orchestratorId && item.paneId && panesOf(o).has(item.paneId);
      return { orchestratorId: o.id, paneId: samePane ? item.paneId : o.leadPaneId, closedId: null };
    }
    // The card's own tab's record first; a request's older Session only when the card named none.
    closedId ??= hit.closedId;
  }
  return { orchestratorId: null, paneId: null, closedId };
}

/**
 * The card with its target applied: ids rewritten, and Open offered only when it goes somewhere (a live tab or a
 * closed transcript; a PR card can always open its PR).
 */
export function retarget(item: AttentionItem, src: TargetSources): AttentionItem {
  const t = resolveTarget(item, src);
  const opens = !!t.orchestratorId || !!t.closedId || (item.kind === 'pr' && !!item.pr);
  const hasOpen = item.actions.includes('open');
  let actions = item.actions;
  if (hasOpen && !opens) actions = actions.filter((a) => a !== 'open');
  // A delivered outcome offers Open once it has somewhere to go (its Session, or its transcript once closed).
  if (!hasOpen && opens && (item.kind === 'plan' || item.kind === 'ops' || item.kind === 'answer') && !item.chat) {
    const i = actions.indexOf('dismiss');
    actions = i < 0 ? [...actions, 'open'] : [...actions.slice(0, i), 'open', ...actions.slice(i)];
  }
  const same = t.orchestratorId === item.orchestratorId && t.paneId === item.paneId && (t.closedId ?? null) === (item.closedId ?? null) && actions === item.actions;
  if (same) return item;
  return { ...item, orchestratorId: t.orchestratorId, paneId: t.paneId, closedId: t.closedId, actions };
}

/** A tab that is gone for good: closed (a record exists) and not reopened as a live tab. */
export function closedForGood(tabId: string, src: TargetSources): string | null {
  const hit = follow(tabId, src);
  return hit.live ? null : hit.closedId;
}
