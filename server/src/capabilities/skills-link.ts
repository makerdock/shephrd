import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import type { SkillLinkEntry, SkillLinkStatus } from '@shephrd/shared';
import { config } from '../config.ts';

/**
 * The one-time, reversible link of the user's Claude skills into `~/.agents/skills`, the shared folder Codex and Devin
 * read (docs/plans/agent-tools-spikes.md). It writes a global folder, so it only ever runs as an explicit action the
 * user approves, never on its own.
 *
 * Rules:
 * - Linking adds a symlink `~/.agents/skills/<name>` → `~/.claude/skills/<name>` for each Claude skill folder missing
 *   there. It never overwrites: a file, folder or link (even a broken one) already at that name is skipped.
 * - What it made is recorded in `<dataDir>/skills-link.json` (0600). A second run makes nothing new.
 * - Unlinking removes only the manifest's links, and only while each is still a symlink to the recorded source; a name
 *   the user replaced since is left alone. Then the manifest is cleared.
 *
 * Every path is injectable (`home`, `dataDir`) so tests run against a temp HOME and never touch the real folders.
 */

export interface SkillLinkPaths {
  /** `~/.claude/skills`: where the skills come from. */
  claudeSkills: string;
  /** `~/.agents/skills`: where the links go. */
  agentsSkills: string;
  /** `<dataDir>/skills-link.json`: what Shephrd made. */
  manifest: string;
}

interface Manifest {
  version: 1;
  links: SkillLinkEntry[];
}

export function skillLinkPaths(home: string = os.homedir(), dataDir: string = config.dataDir): SkillLinkPaths {
  return {
    claudeSkills: path.join(home, '.claude', 'skills'),
    agentsSkills: path.join(home, '.agents', 'skills'),
    manifest: path.join(dataDir, 'skills-link.json'),
  };
}

function readManifest(file: string): SkillLinkEntry[] {
  try {
    const raw = JSON.parse(fs.readFileSync(file, 'utf8')) as Partial<Manifest>;
    if (!Array.isArray(raw.links)) return [];
    return raw.links.filter(
      (l): l is SkillLinkEntry =>
        !!l && typeof l.name === 'string' && typeof l.target === 'string' && typeof l.source === 'string',
    );
  } catch {
    // No manifest yet (or an unreadable one): nothing made.
    return [];
  }
}

function writeManifest(file: string, links: SkillLinkEntry[]): void {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const body: Manifest = { version: 1, links };
  const tmp = `${file}.${process.pid}.tmp`;
  fs.writeFileSync(tmp, `${JSON.stringify(body, null, 2)}\n`, { mode: 0o600 });
  fs.renameSync(tmp, file);
  // `mode` applies only when the file is created; make sure an older file is 0600 too.
  fs.chmodSync(file, 0o600);
}

/** Anything at all at `p`, a broken symlink included. */
function exists(p: string): boolean {
  try {
    fs.lstatSync(p);
    return true;
  } catch {
    return false;
  }
}

/** `entry.target` is still the symlink Shephrd made: a link whose text is the recorded source. */
function stillOurs(entry: SkillLinkEntry): boolean {
  try {
    return fs.lstatSync(entry.target).isSymbolicLink() && fs.readlinkSync(entry.target) === entry.source;
  } catch {
    return false;
  }
}

/** The Claude skill folders (or links to folders), by name, skipping dotfiles. */
function claudeSkillNames(dir: string): string[] {
  let names: string[];
  try {
    names = fs.readdirSync(dir);
  } catch {
    return [];
  }
  return names
    .filter((name) => !name.startsWith('.'))
    .filter((name) => {
      try {
        return fs.statSync(path.join(dir, name)).isDirectory();
      } catch {
        // A broken link in ~/.claude/skills: nothing to link to.
        return false;
      }
    })
    .sort();
}

function status(paths: SkillLinkPaths, manifest: SkillLinkEntry[]): SkillLinkStatus {
  const made = manifest.filter(stillOurs);
  const ours = new Set(made.map((m) => m.name));
  const toLink: SkillLinkEntry[] = [];
  const skipped: string[] = [];
  for (const name of claudeSkillNames(paths.claudeSkills)) {
    if (ours.has(name)) continue;
    const target = path.join(paths.agentsSkills, name);
    if (exists(target)) skipped.push(name);
    else toLink.push({ name, target, source: path.join(paths.claudeSkills, name) });
  }
  return { linked: manifest.length > 0, toLink, skipped, made };
}

/** What linking would do now, and what Shephrd already made. Reads only. */
export function planLink(home?: string, dataDir?: string): SkillLinkStatus {
  const paths = skillLinkPaths(home, dataDir);
  return status(paths, readManifest(paths.manifest));
}

/**
 * Link every Claude skill missing from `~/.agents/skills` (creating the folder if absent) and record each new link in
 * the manifest. Never overwrites; a name that appears between the plan and the write is skipped too.
 */
export function link(home?: string, dataDir?: string): SkillLinkStatus {
  const paths = skillLinkPaths(home, dataDir);
  const manifest = readManifest(paths.manifest);
  const plan = status(paths, manifest);
  if (plan.toLink.length === 0) return plan;
  fs.mkdirSync(paths.agentsSkills, { recursive: true });
  const made: SkillLinkEntry[] = [];
  for (const entry of plan.toLink) {
    try {
      // `symlink` fails with EEXIST rather than replacing anything, so this can't overwrite.
      fs.symlinkSync(entry.source, entry.target, 'dir');
      made.push(entry);
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code !== 'EEXIST') throw err;
    }
  }
  const byName = new Map(manifest.map((m) => [m.name, m]));
  for (const m of made) byName.set(m.name, m);
  const next = [...byName.values()].sort((a, b) => a.name.localeCompare(b.name));
  if (made.length > 0) writeManifest(paths.manifest, next);
  return status(paths, next);
}

/**
 * Remove the links Shephrd made, only where each is still the symlink it made (a name the user replaced is left as it
 * is), then clear the manifest.
 */
export function unlink(home?: string, dataDir?: string): SkillLinkStatus {
  const paths = skillLinkPaths(home, dataDir);
  for (const entry of readManifest(paths.manifest)) {
    if (stillOurs(entry)) fs.unlinkSync(entry.target);
  }
  fs.rmSync(paths.manifest, { force: true });
  return status(paths, []);
}
