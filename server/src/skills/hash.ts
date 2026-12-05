import { createHash } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';

/**
 * `computedHash`, the skills CLI's algorithm (skills-lock.json v2, `hashSkillFiles` in vercel-labs/skills 1.10): files
 * sorted by their UTF-8 path bytes, then SHA-256 over `path \0 length \0 content` for each. A file holding a NUL byte is
 * binary and hashed as is; any other has CRLF turned into LF first (and `length` is of that normalized content).
 * `metadata.json`, `.git`, `__pycache__` and `__pypackages__` are not part of a skill.
 */

const EXCLUDE_FILES = new Set(['metadata.json']);
const EXCLUDE_DIRS = new Set(['.git', '__pycache__', '__pypackages__']);

export const isExcludedName = (name: string, isDir: boolean): boolean => EXCLUDE_FILES.has(name) || (isDir && EXCLUDE_DIRS.has(name));

export interface HashFile {
  /** Relative, `/`-separated. */
  path: string;
  content: Buffer;
}

function normalize(content: Buffer): Buffer {
  if (content.includes(0) || !content.includes('\r\n')) return content;
  return Buffer.from(content.toString('latin1').replaceAll('\r\n', '\n'), 'latin1');
}

export function hashFiles(files: HashFile[]): string {
  const entries = files.map((f) => ({ path: Buffer.from(f.path, 'utf8'), content: normalize(f.content) }));
  entries.sort((a, b) => Buffer.compare(a.path, b.path));
  const h = createHash('sha256');
  for (const e of entries) {
    h.update(e.path);
    h.update('\0');
    h.update(String(e.content.length));
    h.update('\0');
    h.update(e.content);
  }
  return h.digest('hex');
}

/** The files of a skill folder that count for the hash: regular files only, excluded names skipped. Never follows a link. */
export function listFiles(dir: string, prefix = ''): { path: string; abs: string; size: number; mode: number }[] {
  const out: { path: string; abs: string; size: number; mode: number }[] = [];
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    const abs = path.join(dir, entry.name);
    if (entry.isDirectory()) {
      if (isExcludedName(entry.name, true)) continue;
      out.push(...listFiles(abs, `${prefix}${entry.name}/`));
    } else if (entry.isFile()) {
      if (isExcludedName(entry.name, false)) continue;
      const st = fs.statSync(abs);
      out.push({ path: `${prefix}${entry.name}`, abs, size: st.size, mode: st.mode });
    }
    // A symlink or anything else is not a file of the skill (the fetcher refuses them before they get this far).
  }
  return out;
}

export function computedHash(dir: string): string {
  return hashFiles(listFiles(dir).map((f) => ({ path: f.path, content: fs.readFileSync(f.abs) })));
}
