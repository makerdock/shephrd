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
 * `<dataDir>/streamed-messages.json`: `{ [sessionId]: msgId[] }`, the newest `PER_SESSION` ids of the newest `SESSIONS`.
 * Messages streamed before that horizon fall back to their uuid, which only matters to an app that kept them open since.
 */

const PER_SESSION = 400;
const SESSIONS = 100;

let cache: Map<string, string[]> | null = null;

const file = () => path.join(config.dataDir, 'streamed-messages.json');

function load(): Map<string, string[]> {
  if (cache) return cache;
  cache = new Map();
  try {
    const raw = JSON.parse(fs.readFileSync(file(), 'utf8')) as Record<string, unknown>;
    for (const [sessionId, ids] of Object.entries(raw)) {
      if (Array.isArray(ids)) cache.set(sessionId, ids.filter((x): x is string => typeof x === 'string'));
    }
  } catch {
    // No record yet, or unreadable: nothing was streamed as far as this run knows.
  }
  return cache;
}

function save(map: Map<string, string[]>) {
  try {
    fs.mkdirSync(config.dataDir, { recursive: true });
    const tmp = `${file()}.${process.pid}.tmp`;
    fs.writeFileSync(tmp, JSON.stringify(Object.fromEntries(map)));
    fs.renameSync(tmp, file());
  } catch (err) {
    console.error('[transcripts] saving streamed message ids failed:', (err as Error).message);
  }
}

/** The chat message id of the `segment`th text message of API message `msgId` (segments are split by tool calls). */
export const streamMessageId = (msgId: string, segment: number) => `stream:${msgId}:${segment}`;

/** Record that `msgId`'s text is being streamed in `sessionId`. Idempotent; written at once (one write per API message). */
export function markStreamed(sessionId: string, msgId: string): void {
  const map = load();
  const ids = map.get(sessionId) ?? [];
  if (ids.includes(msgId)) return;
  ids.push(msgId);
  if (ids.length > PER_SESSION) ids.splice(0, ids.length - PER_SESSION);
  // Re-insert so the most recently streamed session is last, and the oldest sessions go first.
  map.delete(sessionId);
  map.set(sessionId, ids);
  while (map.size > SESSIONS) map.delete(map.keys().next().value!);
  save(map);
}

/** Whether `msgId`'s text was streamed in `sessionId`. */
export function wasStreamed(sessionId: string, msgId: string): boolean {
  return load().get(sessionId)?.includes(msgId) ?? false;
}

/** Tests only: forget the in-memory copy so the next call reads the file again. */
export function resetStreamedCache(): void {
  cache = null;
}
