import type { ChatMessage, TranscriptPage } from '@shephrd/shared';

/** The most a page holds, whatever the request asks. */
export const MAX_PAGE = 500;

/**
 * A page of a transcript, read from the tracker's parsed messages (oldest first): the newest `limit` messages older
 * than the message `before` (the newest overall without it), oldest first. A `before` that is no longer there (the
 * tracker keeps the latest `maxMessagesPerSession`) gives an empty last page.
 */
export function pageOf(messages: ChatMessage[], opts: { limit: number; before?: string | null }): { messages: ChatMessage[]; page: TranscriptPage } {
  const limit = Math.max(1, Math.min(MAX_PAGE, Math.floor(opts.limit)));
  const end = opts.before ? messages.findIndex((m) => m.id === opts.before) : messages.length;
  if (end < 0) return { messages: [], page: { cursor: null, hasMore: false } };
  const start = Math.max(0, end - limit);
  const slice = messages.slice(start, end);
  return { messages: slice, page: { cursor: slice[0]?.id ?? null, hasMore: start > 0 } };
}

/** `?limit=&before=` from a request's query, or null for the whole transcript. */
export function pageQuery(query: Record<string, unknown>): { limit: number; before: string | null } | null {
  const limit = Number(query.limit);
  if (!Number.isFinite(limit) || limit <= 0) return null;
  return { limit, before: typeof query.before === 'string' && query.before ? query.before : null };
}
