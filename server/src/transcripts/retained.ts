import fs from 'node:fs';
import path from 'node:path';
import type { ChatMessage } from '@shephrd/shared';
import { config } from '../config.ts';
import { redactDeep } from '../redact.ts';

/**
 * A pane's conversation, kept after the pane leaves the fleet (a finished Session closing, its box or worktree going,
 * herdr restarting without it): `<dataDir>/transcripts/<pane>.json`, written atomically as the transcript poll sees it
 * change, so it survives a server restart and the harness's own file or box going away. `Fleet.content` serves it for
 * a pane herdr no longer lists, after trying the harness file first (which is the fuller, newer copy when it exists).
 *
 * Bounded: the newest `MAX_MESSAGES` messages, at most `MAX_BYTES` a file (oldest dropped first), at most `MAX_FILES`
 * files, none older than `MAX_AGE_MS`. Messages are redacted (`redactDeep`) before they are written.
 */
export interface RetainedPane {
  kind: string;
  sessionId: string | null;
  cwd: string;
  messages: ChatMessage[];
  /** When it was last written (ms epoch). */
  at: number;
}

export const MAX_MESSAGES = 400;
export const MAX_BYTES = 2_000_000;
export const MAX_FILES = 150;
export const MAX_AGE_MS = 30 * 86_400_000;
/** The most often one pane is rewritten: the poll runs every 1.5 s and a streaming reply changes it every tick. */
const WRITE_EVERY_MS = 5_000;

const dir = () => path.join(config.dataDir, 'transcripts');
const fileOf = (paneId: string) => path.join(dir(), `${paneId.replace(/[^A-Za-z0-9._-]/g, '_')}.json`);

/** Newest messages that fit the caps, oldest first; null when even the newest message alone is over the byte cap. */
export function bound(messages: ChatMessage[]): ChatMessage[] {
  let kept = messages.slice(-MAX_MESSAGES);
  while (kept.length > 1 && JSON.stringify(kept).length > MAX_BYTES) kept = kept.slice(Math.ceil(kept.length / 10));
  return JSON.stringify(kept).length > MAX_BYTES ? [] : kept;
}

const written = new Map<string, { sig: string; at: number }>();
let prunedAt = 0;

/** Keep `messages` as `paneId`'s last known conversation. Cheap to call every poll: unchanged or too soon writes nothing. */
export function keepTranscript(paneId: string, p: Omit<RetainedPane, 'at'>, now = Date.now()): void {
  const last = p.messages[p.messages.length - 1];
  const sig = `${p.sessionId}\0${p.messages.length}\0${last?.id}\0${last?.text?.length}`;
  const prev = written.get(paneId);
  if (prev && (prev.sig === sig || now - prev.at < WRITE_EVERY_MS)) return;
  try {
    const f = fileOf(paneId);
    fs.mkdirSync(dir(), { recursive: true });
    const entry: RetainedPane = redactDeep({ ...p, messages: bound(p.messages), at: now });
    fs.writeFileSync(`${f}.tmp`, JSON.stringify(entry));
    fs.renameSync(`${f}.tmp`, f);
    written.set(paneId, { sig, at: now });
    prune(now);
  } catch (err) {
    console.error('[transcripts] not kept:', (err as Error).message);
  }
}

/** What was kept for `paneId`, or null when nothing was (or the file is unreadable or too old). */
export function keptTranscript(paneId: string, now = Date.now()): RetainedPane | null {
  try {
    const j = JSON.parse(fs.readFileSync(fileOf(paneId), 'utf8')) as Partial<RetainedPane>;
    if (typeof j.kind !== 'string' || typeof j.cwd !== 'string' || typeof j.at !== 'number' || !Array.isArray(j.messages)) return null;
    if (now - j.at > MAX_AGE_MS) return null;
    return { kind: j.kind, sessionId: j.sessionId ?? null, cwd: j.cwd, messages: j.messages, at: j.at };
  } catch {
    return null;
  }
}

/** Drop files past `MAX_AGE_MS`, then the oldest beyond `MAX_FILES`. At most once a minute. */
export function prune(now = Date.now()): void {
  if (now - prunedAt < 60_000) return;
  prunedAt = now;
  try {
    const files = fs
      .readdirSync(dir())
      .filter((n) => n.endsWith('.json'))
      .map((n) => ({ n, t: fs.statSync(path.join(dir(), n)).mtimeMs }))
      .sort((a, b) => b.t - a.t);
    files.forEach((f, i) => {
      if (i >= MAX_FILES || now - f.t > MAX_AGE_MS) fs.rmSync(path.join(dir(), f.n), { force: true });
    });
  } catch {
    // Nothing kept yet.
  }
}

/** Forget a pane's in-memory write state (tests simulate a restart with it). */
export function resetKept(): void {
  written.clear();
  prunedAt = 0;
}
