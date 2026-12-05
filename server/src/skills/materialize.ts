import fs from 'node:fs';
import path from 'node:path';
import type { InstalledSkill } from '@shephrd/shared';
import { appendAudit } from './audit.ts';
import type { SkillsPaths } from './paths.ts';
import { storeDir, verifyStore } from './store.ts';

/**
 * Enabled skills reach the harnesses through the user-level folders (`SkillsPaths.targets`). By default each is a
 * symlink to the immutable store folder (S1: Claude Code and OpenCode follow it). `SHEPHRD_SKILLS_COPY=1` is the one
 * switch that makes a real copy instead, for a harness that stops following links.
 *
 * Ownership, like capabilities/skills-link.ts: what Shephrd made is recorded in `links.json`; a name that exists and is
 * not ours is never overwritten or removed (it is reported as the skill's `collision`), and an entry is only removed
 * while it is still what we made.
 */

export const COPY_MODE = process.env.SHEPHRD_SKILLS_COPY === '1';
const MARKER = '.shephrd-managed';

export interface LinkEntry {
  id: string;
  name: string;
  target: string;
  /** The store folder (symlink) or the hash copied (copy). */
  source: string;
  mode: 'symlink' | 'copy';
}

export function readLinks(file: string): LinkEntry[] {
  try {
    const raw = JSON.parse(fs.readFileSync(file, 'utf8')) as { links?: LinkEntry[] };
    return (raw.links ?? []).filter((l) => !!l && typeof l.id === 'string' && typeof l.target === 'string' && typeof l.source === 'string' && (l.mode === 'symlink' || l.mode === 'copy'));
  } catch {
    return [];
  }
}

function writeLinks(file: string, links: LinkEntry[]): void {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const tmp = `${file}.${process.pid}.tmp`;
  fs.writeFileSync(tmp, `${JSON.stringify({ version: 1, links }, null, 2)}\n`, { mode: 0o600 });
  fs.renameSync(tmp, file);
  fs.chmodSync(file, 0o600);
}

const exists = (p: string) => {
  try {
    fs.lstatSync(p);
    return true;
  } catch {
    return false;
  }
};

function stillOurs(e: LinkEntry): boolean {
  try {
    const st = fs.lstatSync(e.target);
    if (e.mode === 'symlink') return st.isSymbolicLink() && fs.readlinkSync(e.target) === e.source;
    return st.isDirectory() && fs.readFileSync(path.join(e.target, MARKER), 'utf8').startsWith(`${e.id}:`);
  } catch {
    return false;
  }
}

function remove(e: LinkEntry): void {
  if (!stillOurs(e)) return;
  if (e.mode === 'symlink') fs.unlinkSync(e.target);
  else fs.rmSync(e.target, { recursive: true, force: true });
}

function place(e: LinkEntry, storeFolder: string, hash: string): void {
  fs.mkdirSync(path.dirname(e.target), { recursive: true });
  const tmp = `${e.target}.shephrd-${process.pid}.tmp`;
  fs.rmSync(tmp, { recursive: true, force: true });
  if (e.mode === 'symlink') {
    fs.symlinkSync(storeFolder, tmp, 'dir');
    fs.renameSync(tmp, e.target);
  } else {
    fs.cpSync(storeFolder, tmp, { recursive: true });
    fs.writeFileSync(path.join(tmp, MARKER), `${e.id}:${hash}\n`);
    if (stillOurs(e)) fs.rmSync(e.target, { recursive: true, force: true });
    fs.renameSync(tmp, e.target);
  }
}

/** Link (or copy) one skill into every target. Returns the notes for names that were not ours to take. */
function materializeOne(paths: SkillsPaths, skill: InstalledSkill, links: LinkEntry[]): { links: LinkEntry[]; notes: string[] } {
  const mine = links.filter((l) => l.id === skill.id);
  const rest = links.filter((l) => l.id !== skill.id);
  const folder = storeDir(paths.store, skill.hash);
  const mode: LinkEntry['mode'] = COPY_MODE ? 'copy' : 'symlink';
  const notes: string[] = [];
  const made: LinkEntry[] = [];
  for (const dir of paths.targets) {
    const target = path.join(dir, skill.name);
    const entry: LinkEntry = { id: skill.id, name: skill.name, target, mode, source: mode === 'symlink' ? folder : skill.hash };
    const prev = mine.find((l) => l.target === target);
    if (exists(target) && !(prev && stillOurs(prev))) {
      notes.push(`${target} already exists and is not Shephrd's; skipped`);
      continue;
    }
    // Ours from an earlier version of this skill (or the other mode): replaced in place.
    if (prev && prev.mode !== mode) remove(prev);
    place(entry, folder, skill.hash);
    made.push(entry);
  }
  // Links this skill no longer wants (the name changed, or a target was dropped).
  for (const l of mine) if (!made.some((m) => m.target === l.target)) remove(l);
  return { links: [...rest, ...made], notes };
}

export interface SyncResult {
  skills: InstalledSkill[];
  changed: boolean;
}

/**
 * Bring the folders in line with the registry: enabled skills linked, everything else (disabled, pending, removed)
 * unlinked. An enabled skill whose store folder no longer hashes to its `reviewedHash` is disabled, audited and
 * reported on its `collision`, and never linked.
 */
export function syncSkills(paths: SkillsPaths, skills: InstalledSkill[], by = 'system'): SyncResult {
  let links = readLinks(paths.links);
  let changed = false;
  const out = skills.map((s): InstalledSkill => {
    if (s.state !== 'enabled') {
      for (const l of links.filter((x) => x.id === s.id)) remove(l);
      links = links.filter((l) => l.id !== s.id);
      return s;
    }
    if (!s.reviewedHash || s.reviewedHash !== s.hash || !verifyStore(paths.store, s.hash)) {
      for (const l of links.filter((x) => x.id === s.id)) remove(l);
      links = links.filter((l) => l.id !== s.id);
      appendAudit(paths.audit, { by, id: s.id, action: 'tamper-disabled', hash: s.hash });
      changed = true;
      return { ...s, state: 'disabled', collision: 'the stored files no longer match the reviewed version; disabled' };
    }
    const r = materializeOne(paths, s, links);
    links = r.links;
    const collision = r.notes.length > 0 ? r.notes.join('; ') : undefined;
    if (collision !== s.collision) {
      changed = true;
      const { collision: _drop, ...rest } = s;
      return collision ? { ...rest, collision } : rest;
    }
    return s;
  });
  // Links of a skill that is no longer in the registry.
  const ids = new Set(skills.map((s) => s.id));
  for (const l of links.filter((x) => !ids.has(x.id))) remove(l);
  links = links.filter((l) => ids.has(l.id));
  writeLinks(paths.links, links);
  return { skills: out, changed };
}
