import fs from 'node:fs';
import path from 'node:path';

/**
 * A repo's `skills-lock.json` (v2, the skills CLI's format): `{version, skills: {<name>: {source, sourceType, commit,
 * skillPath, computedHash}}}`. Reading validates shapes and keeps every field it does not know; writing changes only
 * the one entry. A file that is not valid JSON of that shape is never overwritten (`LockError`).
 */

export const LOCK_FILE = 'skills-lock.json';
const MAX_LOCK_BYTES = 512 * 1024;

export interface LockEntry {
  source: string;
  sourceType: 'github';
  commit: string;
  skillPath: string;
  computedHash: string;
}

export class LockError extends Error {}

interface LockDoc {
  version: number;
  skills: Record<string, Record<string, unknown>>;
  [k: string]: unknown;
}

export function readLockDoc(dir: string): LockDoc | null {
  const file = path.join(dir, LOCK_FILE);
  let text: string;
  try {
    const st = fs.lstatSync(file);
    if (!st.isFile() || st.size > MAX_LOCK_BYTES) throw new LockError(`${LOCK_FILE} is not a regular file under 512 KB`);
    text = fs.readFileSync(file, 'utf8');
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === 'ENOENT') return null;
    throw err instanceof LockError ? err : new LockError(`${LOCK_FILE} could not be read`);
  }
  let j: unknown;
  try {
    j = JSON.parse(text);
  } catch {
    throw new LockError(`${LOCK_FILE} is not valid JSON`);
  }
  const d = j as Partial<LockDoc> | null;
  if (!d || typeof d !== 'object' || Array.isArray(d) || !d.skills || typeof d.skills !== 'object' || Array.isArray(d.skills)) {
    throw new LockError(`${LOCK_FILE} does not look like a skills lock file`);
  }
  return d as LockDoc;
}

/** The file's text with `name` set to `entry` (an existing file keeps its other entries and fields; a missing one is v2). */
export function lockWith(dir: string, name: string, entry: LockEntry): string {
  const doc = readLockDoc(dir) ?? { version: 2, skills: {} };
  doc.skills = { ...doc.skills, [name]: { ...doc.skills[name], ...entry } };
  const sorted = Object.fromEntries(Object.entries(doc.skills).sort(([a], [b]) => a.localeCompare(b)));
  return `${JSON.stringify({ ...doc, skills: sorted }, null, 2)}\n`;
}

/** The recorded entry for `name`, with only the fields that have the right shape. */
export function lockEntry(dir: string, name: string): Partial<LockEntry> | undefined {
  try {
    const e = readLockDoc(dir)?.skills[name];
    if (!e) return undefined;
    const s = (v: unknown) => (typeof v === 'string' ? v : undefined);
    const out: Partial<LockEntry> = {};
    if (s(e.source)) out.source = s(e.source)!;
    const commit = s(e.commit) ?? s(e.ref);
    if (commit) out.commit = commit;
    if (s(e.skillPath)) out.skillPath = s(e.skillPath)!;
    if (s(e.computedHash)) out.computedHash = s(e.computedHash)!;
    return out;
  } catch {
    return undefined;
  }
}
