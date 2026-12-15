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
  // Nothing readable now (the harness file is gone, or herdr has no session id yet) is no reason to lose what was kept.
  if (!p.messages.length) {
    const had = keptTranscript(paneId, now);
    if (had?.messages.length && had.cwd === p.cwd && (!p.sessionId || p.sessionId === had.sessionId)) {
      written.set(paneId, { sig, at: now });
      return;
    }
  }
  try {
    const f = fileOf(paneId);
    fs.mkdirSync(dir(), { recursive: true, mode: 0o700 });
    // `sessionId` before `messages`: `keptBySession` finds a file by its first bytes.
    const entry: RetainedPane = redactDeep({ kind: p.kind, sessionId: p.sessionId, cwd: p.cwd, messages: bound(p.messages), at: now });
    // A conversation is private: the data dir is readable by other accounts on the machine.
    fs.writeFileSync(`${f}.tmp`, JSON.stringify(entry), { mode: 0o600 });
    fs.renameSync(`${f}.tmp`, f);
    written.set(paneId, { sig, at: now });
    prune(now);
  } catch (err) {
    console.error('[transcripts] not kept:', (err as Error).message);
  }
}

/** What was kept for `paneId`, or null when nothing was (or the file is unreadable or too old). */
export function keptTranscript(paneId: string, now = Date.now()): RetainedPane | null {
  return readKept(fileOf(paneId), now);
}

/**
 * What was kept of one agent session, whichever pane it ran in: a closed Session is known by its agent's session id
 * (`workspace-agent/archive.ts` `closedContent`), and herdr may have given its pane id to another agent since. The newest
 * copy wins; only the matching files are parsed.
 */
export function keptBySession(sessionId: string, now = Date.now()): RetainedPane | null {
  const key = `"sessionId":${JSON.stringify(sessionId)}`;
  let best: RetainedPane | null = null;
  let names: string[] = [];
  try {
    names = fs.readdirSync(dir()).filter((n) => n.endsWith('.json'));
  } catch {
    // Nothing kept yet.
  }
  for (const n of names) {
    const f = path.join(dir(), n);
    if (!headOf(f).includes(key)) continue;
    const r = readKept(f, now);
    if (r && r.sessionId === sessionId && (!best || r.at > best.at)) best = r;
  }
  return best;
}

/** A file's first 512 bytes; empty when it can't be read. */
function headOf(file: string): string {
  let fd: number | null = null;
  try {
    fd = fs.openSync(file, 'r');
    const buf = Buffer.alloc(512);
    return buf.toString('utf8', 0, fs.readSync(fd, buf, 0, buf.length, 0));
  } catch {
    return '';
  } finally {
    if (fd !== null) fs.closeSync(fd);
  }
}

function readKept(file: string, now: number): RetainedPane | null {
  try {
    const j = JSON.parse(fs.readFileSync(file, 'utf8')) as Partial<RetainedPane>;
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
