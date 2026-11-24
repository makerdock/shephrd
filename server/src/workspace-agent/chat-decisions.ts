import type { ChatMessage, RequestRecord, ServerEvent } from '@shephrd/shared';
import type { Fleet } from '../fleet.ts';
import { listPaneDecisions, saveRequest } from './ledger.ts';
import { withDecisions } from './chat-cards.ts';

/**
 * Decisions in the chat (`ChatMessage.decision`): the I/O around chat-cards.ts `withDecisions`.
 *
 * - `decorate(paneId, messages)` attaches the decisions asked in a chat to the messages that asked them. Fleet calls it
 *   for every herdr pane's transcript (`Fleet.decorateMessages`: `content` and the `messages` stream), and routes.ts
 *   for the headless Workspace agent's chat (`agent:<workspaceId>`).
 * - `watchDecisions(fleet)` re-sends a decision's message whenever its request changes (asked, picked in chat or on
 *   the card, closed with `update_request`), so the buttons appear and collapse without a reload. The headless chat
 *   picks the change up on its own poll (routes.ts compares each message's decision), so only herdr panes are pushed.
 */

/** A chat's messages with its decisions attached; an anchor found on the way is saved so the next read is direct. */
export function decorate(paneId: string, messages: ChatMessage[]): ChatMessage[] {
  if (!messages.length) return messages;
  const decisions = listPaneDecisions(paneId);
  if (!decisions.length) return messages;
  return withDecisions(messages, decisions, (r, messageId) => {
    r.chat!.anchor.messageId = messageId;
    saveRequest(r);
  });
}

/** Re-sends the message a decision is attached to, on a herdr pane. Retries a little while the transcript catches up. */
async function push(fleet: Fleet, r: RequestRecord, tries = [0, 2000, 6000]): Promise<void> {
  const pane = r.chat?.anchor.paneId;
  if (!pane || pane.startsWith('agent:')) return;
  for (const wait of tries) {
    if (wait) await new Promise((res) => setTimeout(res, wait));
    const c = await fleet.content(pane).catch(() => null);
    if (c?.mode !== 'transcript') return;
    const m = c.messages.find((x) => x.decision?.requestId === r.id);
    if (!m) continue;
    fleet.emit('event', { type: 'messages', paneIds: [pane], sessionId: c.sessionId, messages: [m] } satisfies ServerEvent);
    return;
  }
}

export function watchDecisions(fleet: Fleet) {
  fleet.decorateMessages = decorate;
  fleet.on('event', (ev: ServerEvent) => {
    if (ev.type !== 'request' || ev.request.chat?.kind !== 'decision') return;
    void push(fleet, ev.request).catch((err) => console.error('[chat-decisions] push failed:', (err as Error).message));
  });
}
