import { createHash } from 'node:crypto';
import type { AttentionItem } from '@shephrd/shared';
import type { Fleet } from '../fleet.ts';
import { claimClientId, releaseClientId } from '../http/client-ids.ts';
import { readSupervisorSettings } from '../supervisor/store.ts';
import { RE_CARD } from '../transcripts/reply.ts';
import { matchReply } from './chat-cards.ts';
import { listChatRequests } from './ledger.ts';

/**
 * Card replies go to the Supervisor (supervisor-restructure T6, docs/plans/supervisor-restructure/T6-prd.md).
 *
 * - A typed reply or question on a Needs-you card (`Re: <title> (<kind> <id>) — <text>`, as the Mac's Reply sends it) is
 *   delivered to the Supervisor chat with the card's context, when the Supervisor is `on`. Off or Read-only, or when it
 *   refuses the turn (off, daily cap), the caller sends it to the card's own agent as before: a reply is never dropped.
 * - A button pick (a choice's label or reply) and Approve / Dismiss still resolve the card directly; `tellSupervisor` then
 *   gives the Supervisor a short `[report]` line.
 * - The card's request id is never an instruction id: the context offers a card-scoped one (`card-<hash>`), because
 *   T8's reply check keys on the Supervisor's instruction ids.
 *
 * The Supervisor itself is wired in by `http/routes.ts` (`supervisorLink`), so this file needs no handle on it.
 */

export const supervisorLink: {
  /** A user turn in the Supervisor chat; throws when it refuses (off, daily cap). */
  deliver?: (message: string) => void;
  /** A `[report]` line: sent after a button resolved a card. */
  report?: (message: string) => void;
} = {};

export interface CardReplyTag {
  title: string;
  kind: string;
  id: string;
  text: string;
}

/** The card a message replies to, from its `Re:` tag; null for any other message. */
export function parseCardReply(text: string): CardReplyTag | null {
  const m = RE_CARD.exec(text);
  return m && m[4]!.trim() ? { title: m[1]!, kind: m[2]!, id: m[3]!, text: m[4]!.trim() } : null;
}

/** Whether `text` (the tag's body) is one of the card's own buttons, not words the user typed. */
export function isButtonPick(workspaceId: string, tag: CardReplyTag, paneId?: string): boolean {
  const hit = matchReply(`Re: ${tag.title} (${tag.kind} ${tag.id}) — ${tag.text}`, listChatRequests(workspaceId, 50), paneId);
  return !!hit && hit.chosen !== 'reply';
}

/** An instruction id scoped to this card submit, never the card's request id (letters, digits, `-`, `_`; supervisor/tools-write.ts). */
export function cardInstructionId(cardId: string, submit: string): string {
  return `card-${createHash('sha1').update(`${cardId}\0${submit}`).digest('hex').slice(0, 10)}`;
}

const clip = (s: string, n: number) => (s.length > n ? `${s.slice(0, n - 1)}…` : s);

/** The message the Supervisor receives: the `Re:` line (the chat draws the quote), then the card's context. */
export function cardReplyMessage(fleet: Pick<Fleet, 'state'>, item: AttentionItem, tag: CardReplyTag, instructionId: string): string {
  const ws = fleet.state.workspaces.find((w) => w.id === item.workspaceId);
  const wsName = ws?.profile?.name ?? ws?.name ?? item.workspaceId;
  const refs = [
    item.requestId ? `request ${item.requestId}` : null,
    item.pr ? `PR ${item.pr.repo ?? ''}${item.pr.number ? `#${item.pr.number}` : ''} ${item.pr.url}`.replace(/\s+/g, ' ').trim() : null,
    item.orchestratorId ? `Session ${item.orchestratorId}` : null,
  ].filter(Boolean);
  return [
    `Re: ${item.title} (${item.kind} ${item.id}) — ${tag.text}`,
    '',
    `[card reply] The user typed this on a Needs-you card (not a button). Answer it from evidence, or instruct the owning Workspace agent.`,
    `Card: ${item.title}`,
    `Kind: ${item.kind} · card ${item.id}`,
    `Workspace: ${wsName} (${item.workspaceId})`,
    ...(item.summary ? [`Summary: ${clip(item.summary.replace(/\s+/g, ' ').trim(), 600)}`] : []),
    ...(refs.length ? [`Refs: ${refs.join('; ')}`] : []),
    `If you instruct the Workspace agent about this, pass requestId "${instructionId}" (never the card's request id).`,
  ].join('\n');
}

/** Same submit twice without a client id: the same card and words inside this window. */
const REPEAT_MS = 60_000;

export type CardReplyOutcome = 'supervisor' | 'duplicate' | null;

/**
 * Deliver a typed card reply to the Supervisor. `supervisor`: delivered (the caller answers `via: "supervisor"` and does not
 * send it on); `duplicate`: that submit already went; null: the Supervisor is not taking it, send it to the card's agent.
 */
export function relayTypedReply(fleet: Pick<Fleet, 'state'>, item: AttentionItem, tag: CardReplyTag, clientId: string | null, now = Date.now()): CardReplyOutcome {
  const deliver = supervisorLink.deliver;
  if (!deliver || readSupervisorSettings().mode !== 'on') return null;
  const scope = `card-reply:${item.id}`;
  const key = clientId ?? `text:${createHash('sha1').update(tag.text).digest('hex')}`;
  // Without a client id the claim is the words themselves: release it after the window so the same words can be sent again.
  if (!claimClientId(scope, key, now)) return 'duplicate';
  try {
    deliver(cardReplyMessage(fleet, item, tag, cardInstructionId(item.id, clientId ?? String(now))));
    if (!clientId) setTimeout(() => releaseClientId(scope, key), REPEAT_MS).unref();
    return 'supervisor';
  } catch {
    releaseClientId(scope, key);
    return null;
  }
}

/** Tell the Supervisor a card was resolved by a button; not for its own cards, and nothing while it is off. */
export function tellSupervisor(item: AttentionItem | null, what: string): void {
  if (!item || !supervisorLink.report || readSupervisorSettings().mode === 'off') return;
  try {
    supervisorLink.report(`The user ${what} on the Needs-you card "${clip(item.title, 140)}" (${item.kind} ${item.id}, workspace ${item.workspaceId}). The card is resolved; no reply is needed.`);
  } catch {
    // A report is a courtesy: the card is resolved either way.
  }
}
