import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { MAX_SKILL_TAR_BYTES, type BoxSkillSpec } from '../cloud/prework.ts';
import { computedHash, listFiles } from './hash.ts';
import { skillsPaths } from './paths.ts';

/**
 * Skills Shephrd needs as plain user skills (`~/.claude/skills/<name>`), not as plugins: Claude Code's account plugin sync
 * prunes an uploaded plugin whenever a sync round sees an empty account list (the awwwards plugin went to
 * `~/.claude/plugins/.trash` five times). The files are the user's own, so they are never in this repo: Shephrd keeps a
 * managed copy in its data dir and restores from it. Copies only: nothing is ever moved or deleted from the trash, the
 * synced bucket or a user folder, and a folder that exists is never overwritten.
 */
export const REQUIRED_USER_SKILLS: readonly string[] = ['awwwards'];

export type RequiredState = 'present' | 'restored' | 'missing';
export interface RequiredResult {
  name: string;
  state: RequiredState;
  /** Where a restore came from. */
  from?: 'managed' | 'trash' | 'synced';
}
export interface RequiredOptions {
  home?: string;
  dataDir?: string;
  /** Claude's config folder (default `$CLAUDE_CONFIG_DIR` or `~/.claude`). */
  claudeDir?: string;
  names?: readonly string[];
}

const hasSkillFile = (dir: string) => fs.existsSync(path.join(dir, 'SKILL.md'));
const exists = (p: string) => fs.lstatSync(p, { throwIfNoEntry: false }) !== undefined;

function resolve(opts: RequiredOptions) {
  const p = skillsPaths(opts.home, opts.dataDir);
  const claudeDir = opts.claudeDir ?? (opts.home ? path.join(opts.home, '.claude') : (process.env.CLAUDE_CONFIG_DIR ?? path.join(p.home, '.claude')));
  return { home: p.home, dataDir: p.dataDir, tars: p.tars, claudeDir, names: opts.names ?? REQUIRED_USER_SKILLS };
}

export const userSkillDir = (name: string, opts: RequiredOptions = {}) => path.join(resolve(opts).claudeDir, 'skills', name);
export const managedSkillDir = (name: string, opts: RequiredOptions = {}) => path.join(resolve(opts).dataDir, 'required-skills', name);

/** Copy `src` to `dest` through a temp sibling and a rename, so a reader never sees half a skill. */
function copyDir(src: string, dest: string): void {
  fs.mkdirSync(path.dirname(dest), { recursive: true });
  const tmp = `${dest}.${process.pid}.tmp`;
  fs.rmSync(tmp, { recursive: true, force: true });
  fs.cpSync(src, tmp, { recursive: true, dereference: true });
  fs.rmSync(dest, { recursive: true, force: true }); // only ever our own managed copy or a missing path
  fs.renameSync(tmp, dest);
}

/** Candidate copies in Claude's plugin folders, newest first: `.trash/<ms>-…/<name>/skills/<name>` and `synced/*\/<name>/skills/<name>`. */
function pluginCopies(claudeDir: string, name: string): { dir: string; from: 'trash' | 'synced' }[] {
  const out: { dir: string; from: 'trash' | 'synced'; at: number }[] = [];
  const scan = (root: string, from: 'trash' | 'synced', depth: number) => {
    let entries: fs.Dirent[] = [];
    try {
      entries = fs.readdirSync(root, { withFileTypes: true });
    } catch {
      return;
    }
    for (const e of entries) {
      if (!e.isDirectory()) continue;
      const base = path.join(root, e.name);
      const dir = path.join(base, name, 'skills', name);
      if (hasSkillFile(dir)) out.push({ dir, from, at: fs.statSync(path.join(dir, 'SKILL.md')).mtimeMs });
      else if (depth > 0) scan(base, from, depth - 1);
    }
  };
  scan(path.join(claudeDir, 'plugins', '.trash'), 'trash', 0);
  scan(path.join(claudeDir, 'plugins', 'synced'), 'synced', 1);
  return out.sort((a, b) => b.at - a.at);
}

/**
 * Make every required skill a user skill again. Present: refresh the managed copy (and mirror into `~/.agents/skills`
 * for Codex/Devin/OpenCode). Missing: restore from the managed copy, else the newest trash or synced copy. Never throws.
 */
export function ensureRequiredSkills(opts: RequiredOptions = {}): RequiredResult[] {
  const r = resolve(opts);
  return r.names.map((name): RequiredResult => {
    const user = path.join(r.claudeDir, 'skills', name);
    const managed = path.join(r.dataDir, 'required-skills', name);
    const agents = path.join(r.home, '.agents', 'skills', name);
    try {
      let result: RequiredResult;
      if (hasSkillFile(user)) {
        if (!hasSkillFile(managed) || computedHash(managed) !== computedHash(user)) copyDir(user, managed);
        result = { name, state: 'present' };
      } else if (exists(user)) {
        console.error(`[skills] required skill ${name}: ${user} exists without a SKILL.md; leaving it alone`);
        return { name, state: 'missing' };
      } else {
        const source: { dir: string; from: 'managed' | 'trash' | 'synced' } | undefined = hasSkillFile(managed) ? { dir: managed, from: 'managed' } : pluginCopies(r.claudeDir, name)[0];
        if (!source) return { name, state: 'missing' };
        copyDir(source.dir, user);
        if (source.from !== 'managed') copyDir(source.dir, managed);
        console.log(`[skills] required skill ${name} restored from ${source.from}`);
        result = { name, state: 'restored', from: source.from };
      }
      if (!exists(agents)) copyDir(user, agents);
      return result;
    } catch (err) {
      console.error(`[skills] required skill ${name}:`, (err as Error).message);
      return { name, state: hasSkillFile(user) ? 'present' : 'missing' };
    }
  });
}

/** Whether `/<name>` resolves as a user skill, restoring it first when it can. */
export const requiredSkillPresent = (name: string, opts: RequiredOptions = {}): boolean => ensureRequiredSkills({ ...opts, names: [name] })[0]?.state !== 'missing';

/**
 * The required skills a cloud box gets, as hashed tarballs (the same shape as a registry skill from a workspace copy,
 * which `skillsInstallScript` verifies on the box). One that is missing, oversized or unreadable is left out with a log.
 */
export function requiredBoxSkills(opts: RequiredOptions = {}): BoxSkillSpec[] {
  const r = resolve(opts);
  const out: BoxSkillSpec[] = [];
  for (const res of ensureRequiredSkills(opts)) {
    if (res.state === 'missing') {
      console.warn(`[cloud] required skill ${res.name} is not installed here; boxes will not get it`);
      continue;
    }
    try {
      const dir = path.join(r.claudeDir, 'skills', res.name);
      const hash = computedHash(dir);
      const tarPath = path.join(r.tars, `${hash}.tar`);
      if (!fs.existsSync(tarPath)) {
        fs.mkdirSync(r.tars, { recursive: true });
        const tmp = `${tarPath}.${process.pid}.tmp`;
        execFileSync('tar', ['-cf', tmp, '-C', dir, '.']);
        fs.renameSync(tmp, tarPath);
      }
      if (fs.statSync(tarPath).size > MAX_SKILL_TAR_BYTES || listFiles(dir).length === 0) {
        console.warn(`[cloud] required skill ${res.name} is too large for a box (limit ${MAX_SKILL_TAR_BYTES} bytes); skipped`);
        continue;
      }
      out.push({ name: res.name, hash, tarPath });
    } catch (err) {
      console.error(`[cloud] required skill ${res.name} could not be packed:`, (err as Error).message);
    }
  }
  return out;
}
