import fs from 'node:fs';
import path from 'node:path';
import { config } from '../config.ts';

/**
 * Which Claude API messages had their text streamed to viewers, by session, so the transcript tracker gives the finished
 * message the id the streamed one had (`streamMessageId`) and the apps replace it in place.
 *
 * The SDK backend streams a reply's text before Claude Code writes it to the JSONL (`includePartialMessages`), but the
 * JSONL line's `uuid` (the id the tracker normally uses) only exists once the text block is complete. So a streamed
 * message is named after its API message id instead, and this record tells the tracker which messages those were. It is
 * kept on disk: after a restart the tracker reads the transcript afresh, and an app still holding the streamed id would
 * otherwise get the same message again under its uuid (the apps upsert by id, nothing removes one).
 *
 * Each streamed message also keeps the time it started streaming (its `ts` in the apps), and the finished copy takes
 * that same `ts`: the JSONL line's timestamp is when the text block ended, so without this a long reply moved down the
 * chat when it was finalized, below a message you sent while it was streaming (both apps sort a chat by `ts`).
 *
 * `<dataDir>/streamed-messages.json`: `{ [sessionId]: { [msgId]: startTs[] } }` (one start per segment; the file before
 * the start times was `{ [sessionId]: msgId[] }`, read as no starts), the newest `PER_SESSION` messages of the newest
 * `SESSIONS`. Messages streamed before that horizon fall back to their uuid and line time, which only matters to an app
 * that kept them open since.
 */

const PER_SESSION = 400;
const SESSIONS = 100;

/** Per streamed API message, its segments' start times by index (null: not recorded; JSON keeps the index). */
type Starts = Map<string, (number | null)[]>;
let cache: Map<string, Starts> | null = null;

const file = () => path.join(config.dataDir, 'streamed-messages.json');

function load(): Map<string, Starts> {
  if (cache) return cache;
  cache = new Map();
  try {
    const raw = JSON.parse(fs.readFileSync(file(), 'utf8')) as Record<string, unknown>;
    for (const [sessionId, v] of Object.entries(raw)) {
      const starts: Starts = new Map();
      if (Array.isArray(v)) {
        for (const id of v) if (typeof id === 'string') starts.set(id, []);
      } else if (v && typeof v === 'object') {
        for (const [id, ts] of Object.entries(v)) starts.set(id, Array.isArray(ts) ? ts.map((x) => (typeof x === 'number' ? x : null)) : []);
      }
      cache.set(sessionId, starts);
    }
  } catch {
    // No record yet, or unreadable: nothing was streamed as far as this run knows.
  }
  return cache;
}

function save(map: Map<string, Starts>) {
  try {
    fs.mkdirSync(config.dataDir, { recursive: true });
    const tmp = `${file()}.${process.pid}.tmp`;
    fs.writeFileSync(tmp, JSON.stringify(Object.fromEntries([...map].map(([sid, starts]) => [sid, Object.fromEntries(starts)]))));
    fs.renameSync(tmp, file());
  } catch (err) {
    console.error('[transcripts] saving streamed message ids failed:', (err as Error).message);
  }
}

/** The chat message id of the `segment`th text message of API message `msgId` (segments are split by tool calls). */
export const streamMessageId = (msgId: string, segment: number) => `stream:${msgId}:${segment}`;

/**
 * Record that segment `segment` of `msgId`'s text started streaming in `sessionId` at `ts` (ms epoch), before its first
 * event goes out. Idempotent: the first start of a segment stays. Written at once (one write per streamed message).
 */
export function markStreamed(sessionId: string, msgId: string, segment = 0, ts?: number): void {
  const map = load();
  const starts: Starts = map.get(sessionId) ?? new Map();
  const known = starts.get(msgId);
  if (known && (ts === undefined || typeof known[segment] === 'number')) return;
  const list = known ?? [];
  if (ts !== undefined) {
    while (list.length < segment) list.push(null);
    list[segment] = ts;
  }
  starts.set(msgId, list);
  while (starts.size > PER_SESSION) starts.delete(starts.keys().next().value!);
  // Re-insert so the most recently streamed session is last, and the oldest sessions go first.
  map.delete(sessionId);
  map.set(sessionId, starts);
  while (map.size > SESSIONS) map.delete(map.keys().next().value!);
  save(map);
}

/** Whether `msgId`'s text was streamed in `sessionId`. */
export function wasStreamed(sessionId: string, msgId: string): boolean {
  return load().get(sessionId)?.has(msgId) ?? false;
}

/** When segment `segment` of `msgId` started streaming in `sessionId` (its `ts` in the apps), if recorded. */
export function streamStart(sessionId: string, msgId: string, segment: number): number | undefined {
  const ts = load().get(sessionId)?.get(msgId)?.[segment];
  return typeof ts === 'number' ? ts : undefined;
}

/** Tests only: forget the in-memory copy so the next call reads the file again. */
export function resetStreamedCache(): void {
  cache = null;
}
