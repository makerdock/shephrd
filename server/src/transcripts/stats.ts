import type { FallbackReason, TranscriptStats } from '@shephrd/shared';

/**
 * How chats are read, counted since the server started: transcript polls, and every fallback to a screen read with its
 * reason per pane. Served read-only at `GET /api/stats/transcripts` and logged as one line every few minutes.
 */
const since = Date.now();
const transcripts = { polls: 0, unchanged: 0, bytesRead: 0, trackersCreated: 0 };
const screens = { reads: 0, cacheHits: 0, coalesced: 0, bytes: 0 };
const byPane = new Map<string, { reason: FallbackReason; count: number; sessionId: string | null; cwd: string | null; lastAt: number }>();
const byReason: Partial<Record<FallbackReason, number>> = {};
let fallbacks = 0;
/** Fallbacks that are by design (a cloud mirror pane has no local transcript), kept apart from real misses. */
const EXPECTED: ReadonlySet<FallbackReason> = new Set(['cloud-pane']);

export const stats = {
  transcriptPoll(bytes: number) {
    transcripts.polls++;
    if (bytes === 0) transcripts.unchanged++;
    transcripts.bytesRead += bytes;
  },
  trackerCreated() {
    transcripts.trackersCreated++;
  },
  screenRead(bytes: number) {
    screens.reads++;
    screens.bytes += bytes;
  },
  screenCacheHit() {
    screens.cacheHits++;
  },
  screenCoalesced() {
    screens.coalesced++;
  },
  /** A chat read from `paneId`'s screen instead of a transcript. */
  fallback(paneId: string, reason: FallbackReason, sessionId: string | null = null, cwd: string | null = null) {
    fallbacks++;
    byReason[reason] = (byReason[reason] ?? 0) + 1;
    const cur = byPane.get(paneId);
    byPane.set(paneId, { reason, count: (cur?.count ?? 0) + 1, sessionId, cwd, lastAt: Date.now() });
  },
  snapshot(): TranscriptStats {
    return {
      since,
      transcripts: { ...transcripts },
      screens: { ...screens },
      fallbacks: {
        total: fallbacks,
        expected: Object.entries(byReason).reduce((n, [r, c]) => n + (EXPECTED.has(r as FallbackReason) ? c : 0), 0),
        byReason: { ...byReason },
        byPane: [...byPane].map(([paneId, p]) => ({ paneId, ...p })).sort((a, b) => b.count - a.count),
      },
    };
  },
  /** One line for the log. */
  summary(): string {
    const s = this.snapshot();
    const list = (entries: [string, number][]) => entries.map(([r, n]) => `${r} ${n}`).join(', ') || 'none';
    const reasons = Object.entries(s.fallbacks.byReason) as [FallbackReason, number][];
    const misses = reasons.filter(([r]) => !EXPECTED.has(r));
    const expected = reasons.filter(([r]) => EXPECTED.has(r));
    const missTotal = s.fallbacks.total - s.fallbacks.expected;
    const top = s.fallbacks.byPane.filter((p) => !EXPECTED.has(p.reason)).slice(0, 3).map((p) => `${p.paneId} ${p.count} (${p.reason})`).join(', ');
    return (
      `[stats] transcripts: ${s.transcripts.polls} polls (${s.transcripts.unchanged} unchanged), ${(s.transcripts.bytesRead / 1e6).toFixed(1)} MB parsed, ` +
      `${s.transcripts.trackersCreated} trackers made · screens: ${s.screens.reads} reads, ${s.screens.cacheHits} cached, ${s.screens.coalesced} joined · ` +
      `fallbacks: ${missTotal} misses (${list(misses)})${top ? `; top ${top}` : ''}; ${s.fallbacks.expected} expected (${list(expected)})`
    );
  },
};
