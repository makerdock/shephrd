import { execFile } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { promisify } from 'node:util';
import type { CapabilityHarness, ProjectSkill, ProjectSkillDir, SkillFlag, SkillSource } from '@shephrd/shared';
import { scanSkill } from './flags.ts';
import { computedHash } from './hash.ts';

/**
 * A Workspace's own project skills (D8: its primary checkout), read-only. Per name one `ProjectSkill` merging the five
 * folders; hash and flags from the first folder in `DIRS` order. A symlinked skill folder is listed with a flag and never
 * followed outside the repo root (its hash is ''). Nothing here returns file contents or a path outside the root.
 */

const run = promisify(execFile);

export const DIRS: { dir: ProjectSkillDir; harnesses: CapabilityHarness[] }[] = [
  { dir: '.claude/skills', harnesses: ['claude'] },
  { dir: '.agents/skills', harnesses: ['codex', 'devin'] },
  { dir: '.devin/skills', harnesses: ['devin'] },
  { dir: '.cognition/skills', harnesses: ['devin'] },
  // OpenCode reads `.opencode/skills` and `.agents/skills` (S1), but `CapabilityHarness` has no `opencode` (widening it is a
  // wire change with a Swift mirror), so its folder lists no harness yet. TODO(skills): add 'opencode' when the contract does.
  { dir: '.opencode/skills', harnesses: [] },
];

const NAME_RE = /^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/;
const REPO_RE = /^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/;
const SHA_RE = /^[0-9a-f]{40}$/;
const MAX_NAME_ENTRIES = 500;

function readHead(file: string, max = 64 * 1024): string {
  const fd = fs.openSync(file, 'r');
  try {
    const b = Buffer.alloc(max);
    const n = fs.readSync(fd, b, 0, max, 0);
    return b.subarray(0, n).toString('utf8');
  } finally {
    fs.closeSync(fd);
  }
}

/** The text between the opening `---` and the next `---` line, or ''. */
function frontmatterOf(text: string): string {
  const m = /^---\r?\n([\s\S]*?)\r?\n---(?:\r?\n|$)/.exec(text);
  return m?.[1] ?? '';
}

/** `description` from SKILL.md frontmatter; tolerates missing or invalid frontmatter ('') and a folded/quoted scalar. */
export function descriptionOf(skillMd: string): string {
  const fm = frontmatterOf(skillMd);
  const lines = fm.split(/\r?\n/);
  const i = lines.findIndex((l) => /^description\s*:/.test(l));
  if (i < 0) return '';
  let v = lines[i]!.replace(/^description\s*:\s*/, '');
  if (/^[>|][+-]?$/.test(v) || v === '') {
    const parts: string[] = [];
    for (let j = i + 1; j < lines.length && /^\s+\S/.test(lines[j]!); j++) parts.push(lines[j]!.trim());
    v = parts.join(' ');
  }
  v = v.replace(/^(["'])(.*)\1$/, '$2').trim();
  return v.slice(0, 500);
}

async function git(root: string, args: string[]): Promise<{ code: number; out: string }> {
  try {
    const { stdout } = await run('git', ['-C', root, ...args], { timeout: 10_000, maxBuffer: 8 * 1024 * 1024 });
    return { code: 0, out: stdout };
  } catch (err) {
    const code = (err as { code?: unknown }).code;
    return { code: typeof code === 'number' ? code : -1, out: '' };
  }
}

async function gitState(root: string, rels: string[]): Promise<Map<string, ProjectSkill['dirs'][number]['gitState']>> {
  const states = new Map<string, ProjectSkill['dirs'][number]['gitState']>();
  const tracked = await git(root, ['ls-files', '-z', '--', ...DIRS.map((d) => d.dir)]);
  const trackedPaths = tracked.out.split('\0').filter(Boolean);
  for (const rel of rels) {
    if (trackedPaths.some((p) => p === rel || p.startsWith(`${rel}/`))) {
      states.set(rel, 'tracked');
      continue;
    }
    // `git check-ignore -q`: 0 ignored, 1 not ignored, 128 not a repo.
    const ig = await git(root, ['check-ignore', '-q', '--', `${rel}/SKILL.md`]);
    states.set(rel, ig.code === 0 ? 'ignored' : 'untracked');
  }
  return states;
}

/** `skills-lock.json` (v2): `skills.<name>` → `{source, ref|commit, skillPath}`. Shapes validated; anything else is ignored. */
function readLock(root: string): Map<string, SkillSource> {
  const out = new Map<string, SkillSource>();
  try {
    const f = path.join(root, 'skills-lock.json');
    const st = fs.lstatSync(f);
    if (!st.isFile() || st.size > 512 * 1024) return out;
    const j = JSON.parse(fs.readFileSync(f, 'utf8')) as { skills?: unknown };
    if (!j || typeof j.skills !== 'object' || !j.skills || Array.isArray(j.skills)) return out;
    for (const [name, v] of Object.entries(j.skills as Record<string, unknown>)) {
      if (!NAME_RE.test(name) || !v || typeof v !== 'object') continue;
      const e = v as Record<string, unknown>;
      const source = typeof e.source === 'string' && REPO_RE.test(e.source) ? e.source : undefined;
      const sha = [e.commit, e.ref].find((x): x is string => typeof x === 'string' && SHA_RE.test(x));
      const skillPath = typeof e.skillPath === 'string' ? e.skillPath.slice(0, 300) : `${name}`;
      out.set(name, { kind: 'github', repo: source, skillId: name, path: skillPath, ref: sha ?? '' });
    }
  } catch {
    /* missing or unreadable lock file: no provenance */
  }
  return out;
}

export interface ScanResult {
  skills: ProjectSkill[];
  /** Words for a folder that could not be read. */
  notes: string[];
}

export async function scanProjectSkills(root: string): Promise<ScanResult> {
  const notes: string[] = [];
  let realRoot: string;
  try {
    realRoot = fs.realpathSync(root);
  } catch {
    return { skills: [], notes: ['The Workspace folder is not readable.'] };
  }
  const inside = (p: string) => p === realRoot || p.startsWith(realRoot + path.sep);

  interface Hit {
    name: string;
    dir: ProjectSkillDir;
    harnesses: CapabilityHarness[];
    rel: string;
    symlink: boolean;
    abs: string;
    followable: boolean;
  }
  const hits: Hit[] = [];
  for (const { dir, harnesses } of DIRS) {
    const base = path.join(realRoot, dir);
    let entries: fs.Dirent[];
    try {
      // The skills folder itself may be a symlink out of the repo: never follow it out.
      const real = fs.realpathSync(base);
      if (!inside(real)) {
        notes.push(`${dir} points outside the repo and was not read.`);
        continue;
      }
      entries = fs.readdirSync(real, { withFileTypes: true }).slice(0, MAX_NAME_ENTRIES);
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code !== 'ENOENT') notes.push(`${dir} could not be read.`);
      continue;
    }
    for (const e of entries) {
      if (!NAME_RE.test(e.name)) continue;
      const abs = path.join(base, e.name);
      const symlink = e.isSymbolicLink();
      let followable = true;
      if (symlink) {
        try {
          followable = inside(fs.realpathSync(abs)) && fs.statSync(abs).isDirectory();
        } catch {
          followable = false;
        }
      } else if (!e.isDirectory()) continue;
      try {
        if (followable && !fs.statSync(path.join(abs, 'SKILL.md')).isFile()) continue;
        if (!followable && !symlink) continue;
      } catch {
        if (followable) continue; // a folder with no SKILL.md is not a skill
      }
      hits.push({ name: e.name, dir, harnesses, rel: `${dir}/${e.name}`, symlink, abs, followable });
    }
  }

  const states = await gitState(root, hits.map((h) => h.rel));
  const lock = readLock(realRoot);
  const byName = new Map<string, ProjectSkill>();
  for (const h of hits) {
    let sk = byName.get(h.name);
    if (!sk) {
      let description = '';
      let hash = '';
      let flags: SkillFlag[] = [];
      if (h.followable) {
        try {
          description = descriptionOf(readHead(path.join(h.abs, 'SKILL.md')));
        } catch {
          notes.push(`${h.rel}/SKILL.md could not be read.`);
        }
        try {
          hash = computedHash(h.abs);
          flags = scanSkill(h.abs).flags;
        } catch {
          notes.push(`${h.rel} could not be read.`);
        }
      }
      sk = { name: h.name, description, dirs: [], hash, flags, provenance: lock.get(h.name), collidesWithUser: false };
      byName.set(h.name, sk);
    }
    if (h.symlink) {
      sk.flags.push({
        kind: 'symlink',
        path: h.rel,
        note: h.followable ? 'A symlinked folder inside the repo' : 'A symlinked folder pointing outside the repo; not followed',
      });
    }
    sk.dirs.push({ dir: h.dir, harnesses: h.harnesses, gitState: states.get(h.rel) ?? 'untracked' });
  }
  return { skills: [...byName.values()].sort((a, b) => a.name.localeCompare(b.name)), notes };
}
