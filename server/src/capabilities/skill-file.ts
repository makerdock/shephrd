import fs from 'node:fs';
import path from 'node:path';
import type { SkillFolder } from './inventory.ts';

/**
 * The one guarded reader for a skill's SKILL.md (`skill-catalog.ts`, `agent-instructions/read.ts`). A repo is untrusted, and what is read here reaches a
 * model or a client, so a link out of the allowed folder, a device or an endless file is never read.
 */

export interface FileText {
  content: string;
  /** The file's whole size; `content` stops at the caller's `max`. */
  bytes: number;
  truncated: boolean;
}

/** Whether `p` is `root` or under it. Both must be real paths. */
export const inside = (root: string, p: string) => p === root || p.startsWith(root + path.sep);

/** Reads at most `max` bytes of a regular file inside `root`; null for anything else (a symlink out, a directory). */
export function readInside(root: string, abs: string, max: number): FileText | null {
  try {
    if (!inside(root, fs.realpathSync(abs))) return null;
    const st = fs.statSync(abs);
    if (!st.isFile()) return null;
    const fd = fs.openSync(abs, 'r');
    try {
      const buf = Buffer.alloc(Math.min(st.size, max));
      const n = fs.readSync(fd, buf, 0, buf.length, 0);
      return { content: buf.subarray(0, n).toString('utf8'), bytes: st.size, truncated: st.size > max };
    } finally {
      fs.closeSync(fd);
    }
  } catch {
    return null;
  }
}

/**
 * Reads a skill's SKILL.md: a regular file inside the skill's own real folder. A user or plugin skill's folder may be a
 * link to anywhere (the registry links its store into `~/.claude/skills`). A project skill comes from a repo nobody
 * vetted, so its folder must stay inside that checkout. Null otherwise.
 */
export function readSkillFile(folder: SkillFolder, max: number): FileText | null {
  try {
    const real = fs.realpathSync(folder.dir);
    // `base` is `<checkout>/.claude/skills`.
    if (folder.scope === 'project' && !inside(fs.realpathSync(path.dirname(path.dirname(folder.base))), real)) return null;
    return readInside(real, path.join(real, 'SKILL.md'), max);
  } catch {
    return null;
  }
}
