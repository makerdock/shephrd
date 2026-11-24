// Attaches `rich` to the chat messages the transcript trackers produce (transcripts/claude.ts, opencode.ts), so every
// client gets validated segments and none re-parses. Only assistant text is parsed: user, system and tool messages
// never carry rich UI.
import type { ChatMessage, RichSegment } from '@shephrd/shared';
import { withChatMedia } from '../media/chat-media.ts';
import { parseRich } from './parse.ts';
import { TABLE_HINT } from './upgrade.ts';

/** Cheap pre-check: a ```ui fence or a GFM table delimiter row. Text with neither can't produce rich segments. */
export function mightBeRich(text: string): boolean {
  return text.includes('```ui') || TABLE_HINT.test(text);
}

// OpenCode sessions are re-read whole on every refresh, so the same texts come back again and again. `parseRich` is
// pure, so its result is cached by (streaming, text). Small and FIFO: only recent messages repeat.
const CACHE_MAX = 256;
const cache = new Map<string, RichSegment[] | undefined>();

function richFor(text: string, streaming: boolean): RichSegment[] | undefined {
  const key = `${streaming ? 1 : 0}${text}`;
  if (cache.has(key)) return cache.get(key);
  const rich = parseRich(text, { streaming });
  if (cache.size >= CACHE_MAX) cache.delete(cache.keys().next().value!);
  cache.set(key, rich);
  return rich;
}

/**
 * Points the message's local markdown images at their stored copies (`withChatMedia`, media/chat-media.ts: every role,
 * since every tracker passes its messages through here), then sets (or clears) `msg.rich` from `msg.text`, in place,
 * and returns `msg`. Call it whenever an assistant message's
 * text is created or changes. `streaming` means the message may still be arriving, so an unterminated ```ui block
 * at the end is `pending` rather than `invalid`. Deterministic for the same text and flag.
 */
export function withRich(msg: ChatMessage, opts: { streaming?: boolean } = {}): ChatMessage {
  withChatMedia(msg);
  const rich = msg.role === 'assistant' && mightBeRich(msg.text) ? richFor(msg.text, !!opts.streaming) : undefined;
  if (rich) msg.rich = rich;
  else delete msg.rich;
  return msg;
}
