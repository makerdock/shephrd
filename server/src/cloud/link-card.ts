/**
 * The "Needs you" card for a cloud Session whose mirror tab is not attached to its box (`SessionInfo.cloud.link`,
 * `reattach.ts`). It takes the place of the cards read off the tab's screen: after a drop that screen is this Mac's
 * shell, so "waiting for input" there says nothing about the agent in the box.
 *
 * - `reconnecting`: no card. Shephrd is putting the tab back; and no screen card either (`screenIsStale`).
 * - `paused`: a card only when the Session was already waiting on you; an idle Session's box pauses by design.
 * - `deleted`: always. The box is gone, so the Session can only be closed.
 * - `detached`: always, with one option, Reconnect, answered through `POST /agents/:paneId/prompt/answer`
 *   `{optionIndex: 0}` (which the route turns into `reconnect`) so the Mac and iPhone cards need nothing new.
 */
import type { AttentionItem, Orchestrator } from '@shephrd/shared';

const TITLES = {
  paused: 'Cloud box paused',
  deleted: 'Cloud box deleted',
  detached: 'Tab disconnected from its cloud box',
} as const;

/** True while a cloud Session's tab shows this Mac's shell instead of the agent: nothing read off that screen is a prompt. */
export const screenIsStale = (o: Orchestrator): boolean => !!o.session?.cloud?.link;

export function cloudLinkCard(workspaceId: string, o: Orchestrator): AttentionItem | null {
  const link = o.session?.cloud?.link;
  if (!link || link.state === 'reconnecting') return null;
  if (link.state === 'paused' && !o.needsYou) return null;
  return {
    id: `cloud-link:${o.leadPaneId}:${link.state}`,
    workspaceId,
    kind: 'blocked',
    title: `${o.name}: ${TITLES[link.state]}`,
    summary: link.detail,
    headline: link.detail,
    at: link.since,
    orchestratorId: o.id,
    paneId: o.leadPaneId,
    requestId: o.session?.requestId ?? null,
    pr: null,
    options: link.canReconnect ? [{ key: 'reconnect', label: 'Reconnect', description: 'Attach the tab to its box again.' }] : [],
    actions: link.canReconnect ? ['answer', 'open'] : ['open'],
  };
}
