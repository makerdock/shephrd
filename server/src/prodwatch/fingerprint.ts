import { createHash } from 'node:crypto';

/**
 * Prod watch fingerprints (docs/adr/0007-prod-watch.md): `sha(source, kind, normalised signature)`. The normaliser strips
 * everything that changes between two occurrences of the same bug (numbers, ids, hashes, timestamps, line numbers, paths)
 * and keeps what identifies it: the message shape and the top stack frame.
 */

const TS = /\b\d{4}-\d{2}-\d{2}[T ]\d{2}:\d{2}:\d{2}(?:[.,]\d+)?(?:Z|[+-]\d{2}:?\d{2})?\b/g;
const UUID = /\b[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}\b/gi;
const HEX = /\b(?:0x)?[0-9a-f]{7,}\b/gi;
/** A word with letters and digits mixed (`ws-9f3a`, `req_82hd`, `wH12`) that is long enough to be an id, not a name like `utf8`. */
const MIXED_ID = /\b(?=[\w-]*[A-Za-z])(?=[\w-]*\d)[\w-]{6,}\b/g;
const LONG_TOKEN = /\b[A-Za-z0-9+/_-]{24,}={0,2}/g;
const NUMBER = /\d+(?:\.\d+)?/g;

/** One line of message text with its volatile parts replaced by placeholders. */
export function normalise(text: string): string {
  return text
    .replace(TS, '<ts>')
    .replace(UUID, '<id>')
    .replace(HEX, '<hash>')
    .replace(LONG_TOKEN, '<id>')
    .replace(MIXED_ID, '<id>')
    .replace(NUMBER, '<n>')
    .replace(/\s+/g, ' ')
    .trim();
}

const base = (p: string) => p.replace(/^file:\/\//, '').split(/[\\/]/).pop() ?? p;

/**
 * The top stack frame, without line and column numbers or the directory: `at handle (/srv/x/app.ts:12:3)` →
 * `at handle (app.ts)`. Handles Node (`at fn (file:line:col)`), Python (`File "f", line N, in fn`) and Swift/Cocoa
 * (`N  Module  0x… fn + 12`) frames. Null when there is no frame.
 */
export function topFrame(lines: readonly string[]): string | null {
  for (const raw of lines) {
    const line = raw.trim();
    const node = /^at\s+(.*?)\s*\((.+?)(?::\d+){0,2}\)$/.exec(line);
    if (node) return `at ${normalise(node[1]!)} (${base(node[2]!)})`;
    const bare = /^at\s+(.+?)(?::\d+){1,2}$/.exec(line);
    if (bare) return `at ${base(bare[1]!)}`;
    const py = /^File "(.+?)", line \d+, in (.+)$/.exec(line);
    if (py) return `at ${py[2]} (${base(py[1]!)})`;
    const swift = /^\d+\s+(\S+)\s+0x[0-9a-f]+\s+(.+?)(?:\s+\+\s+\d+)?$/i.exec(line);
    if (swift) return `at ${normalise(swift[2]!)} (${swift[1]})`;
  }
  return null;
}

/** The normalised signature of an error: its message's shape plus the top stack frame when there is one. */
export function signatureOf(message: string, stack: readonly string[] = []): string {
  const head = normalise(message.split('\n')[0] ?? '');
  const frame = topFrame(stack);
  return frame ? `${head} | ${frame}` : head;
}

/** `sha(source, kind, signature)`, 20 hex characters. */
export function fingerprint(source: string, kind: string, signature: string): string {
  return createHash('sha256').update(`${source}\0${kind}\0${signature}`).digest('hex').slice(0, 20);
}
