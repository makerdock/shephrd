import fs from 'node:fs';
import type { SkillFlag } from '@shephrd/shared';
import { listFiles } from './hash.ts';

/**
 * A static scan for what a reviewer must look at (never a verdict, never executed). It reads files only to look for a
 * shebang, `allowed-tools` and inline commands; no content leaves this module.
 */

const SCRIPT_EXT = /\.(sh|bash|zsh|fish|py|js|mjs|cjs|ts|rb|pl|php|ps1|bat|cmd|lua)$/i;
const DOC_EXT = /\.(md|mdx|txt)$/i;
export const LARGE_FILE = 100 * 1024;

export function frontmatter(skillMd: string): Record<string, string> {
  const m = /^---\r?\n([\s\S]*?)\r?\n---/.exec(skillMd);
  const out: Record<string, string> = {};
  if (!m) return out;
  for (const line of m[1]!.split(/\r?\n/)) {
    const kv = /^([A-Za-z][\w-]*):\s*(.*)$/.exec(line);
    if (kv) out[kv[1]!.toLowerCase()] = kv[2]!.trim().replace(/^["']|["']$/g, '');
  }
  return out;
}

/** A skill of 1,600 files would otherwise carry 1,600 flags. Per kind at most this many are kept (counts say how many there were). */
export const FLAGS_PER_KIND = 25;
/** Never cut: rare, and exactly what a reviewer must not miss. */
const ALWAYS_KEPT = new Set<SkillFlag['kind']>(['allowed-tools', 'inline-command', 'symlink']);

export interface Scan {
  files: { path: string; size: number; flag?: SkillFlag }[];
  /** Capped per kind (`FLAGS_PER_KIND`) except the rare critical ones. */
  flags: SkillFlag[];
  /** How many files raised each kind, uncapped. */
  flagCounts: Partial<Record<SkillFlag['kind'], number>>;
}

export function scanSkill(dir: string): Scan {
  const files: Scan['files'] = [];
  const flags: SkillFlag[] = [];
  const flagCounts: Scan['flagCounts'] = {};
  for (const f of listFiles(dir).sort((a, b) => (a.path < b.path ? -1 : a.path > b.path ? 1 : 0))) {
    const own: SkillFlag[] = [];
    const content = fs.readFileSync(f.abs);
    const text = content.includes(0) ? '' : content.toString('utf8');
    if (!DOC_EXT.test(f.path)) own.push({ kind: 'non-markdown', path: f.path, note: 'not a markdown or text file' });
    if (f.mode & 0o111) own.push({ kind: 'executable', path: f.path, note: 'has the executable bit' });
    if (SCRIPT_EXT.test(f.path)) own.push({ kind: 'script', path: f.path, note: 'a script an agent may run' });
    if (text.startsWith('#!')) own.push({ kind: 'shebang', path: f.path, note: 'starts with a shebang' });
    if (f.size > LARGE_FILE) own.push({ kind: 'large', path: f.path, note: `${Math.round(f.size / 1024)} KB` });
    if (/\.mdx?$/i.test(f.path)) {
      if (/^```!|(^|[^\\])!`[^`\n]+`/m.test(text)) own.push({ kind: 'inline-command', path: f.path, note: 'runs a shell command when loaded' });
      if (f.path === 'SKILL.md' && 'allowed-tools' in frontmatter(text)) {
        own.push({ kind: 'allowed-tools', path: f.path, note: 'pre-approves tools without a prompt' });
      }
    }
    for (const fl of own) {
      const n = (flagCounts[fl.kind] = (flagCounts[fl.kind] ?? 0) + 1);
      if (n <= FLAGS_PER_KIND || ALWAYS_KEPT.has(fl.kind)) flags.push(fl);
    }
    files.push({ path: f.path, size: f.size, ...(own[0] ? { flag: own[0] } : {}) });
  }
  return { files, flags, flagCounts };
}
