import type { ChatMessage, ReplyRef } from '@shephrd/shared';

/**
 * Replies (docs/API.md "Replies"). A reply travels as plain text so every agent reads it the same way: Claude Code or
 * OpenCode in a herdr tab, and the headless Workspace agent. The apps put a one-line header above your text:
 *
 *   [reply to <message id>] "<short quote>"
 *   <your text>
 *
 * A reply to a Needs-you card sent to the Workspace agent keeps its older format, `Re: <title> (<kind> <id>) — <text>`,
 * because the agent's prompt and the decision-card matcher (chat-cards.ts `matchReply`) read it.
 *
 * `withReply` takes either header out of a user message's `text` and sets `replyTo`, so the apps draw the quote above
 * the bubble and match their pending bubble against the text you typed.
 */

const HEADER = /^\[reply to ([^\s\]]+)\] "(.*)"[ \t]*\r?\n/;
/** `Re: <title> (<kind> <card id>) — <text>`: a reply on a Needs-you card (groups: title, kind, id, text). */
export const RE_CARD = /^Re: (.+?) \(([a-z][\w-]*) ([^\s)]+)\) [—-] ([\s\S]+)$/;

/** Longest quote the header carries; the apps cut theirs to this too. */
export const QUOTE_MAX = 140;

/** The reply as it is sent: the header line, then the text. Used by tests and any server-side sender. */
export function replyText(text: string, ref: ReplyRef): string {
  return `[reply to ${ref.id}] "${quoteOf(ref.quote)}"\n${text}`;
}

/** One line, at most `QUOTE_MAX` characters (with … when cut). */
export function quoteOf(s: string): string {
  const one = s.replace(/\s+/g, ' ').trim();
  return one.length > QUOTE_MAX ? `${one.slice(0, QUOTE_MAX - 1).trimEnd()}…` : one;
}

/** The reply header in `text`, and the text without it; null when `text` is not a reply. */
export function parseReply(text: string): { replyTo: ReplyRef; text: string } | null {
  const h = HEADER.exec(text);
  if (h) {
    const body = text.slice(h[0].length).trim();
    return body ? { replyTo: { id: h[1]!, quote: h[2]! }, text: body } : null;
  }
  const r = RE_CARD.exec(text);
  if (r) {
    const body = r[4]!.trim();
    return body ? { replyTo: { id: r[3]!, quote: quoteOf(r[1]!) }, text: body } : null;
  }
  return null;
}

/** A user message with its reply header moved into `replyTo`; anything else unchanged. */
export function withReply(msg: ChatMessage): ChatMessage {
  if (msg.role !== 'user') return msg;
  const p = parseReply(msg.text);
  return p ? { ...msg, text: p.text, replyTo: p.replyTo } : msg;
}
