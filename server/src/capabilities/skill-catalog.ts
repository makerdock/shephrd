import path from 'node:path';
import type { ComposerCommand, ComposerSkill, ComposerSkills, ComposerSkillSource } from '@shephrd/shared';
import { descriptionOf } from '../skills/project-scan.ts';
import { liveOf, liveSkills, readSkill } from '../taught-skills/store.ts';
import { capabilityInventory, capabilitySkillFolders, type InventoryOptions } from './inventory.ts';
import { getPolicy, resolve } from './policy.ts';
import { readSkillFile } from './skill-file.ts';

/**
 * One list of the skills a Workspace's Workspace agent can use, behind both the composer's `/` autocomplete
 * (`GET /api/workspaces/:id/composer-skills`) and the eve orchestrator (its context block, `skill_list`, `skill_get`
 * and a `/name` message): the inventory's Claude skills (project, user, plugin; the same source as the header "N skills"
 * chip) minus what the Workspace's policy hides, plus the skills taught in chat. A taught skill hides a file skill of
 * the same name. Bodies are read from the skill's own SKILL.md on demand, through `readSkillFile` only (never a link
 * out of the repo); a client never gets a path.
 */

const MAX_DESCRIPTION = 160;
/** A SKILL.md body longer than this is cut, with a note, so one skill cannot fill a model's context. */
export const MAX_SKILL_BODY = 40_000;
/** The most bytes read of a SKILL.md: room for a full body in any script, and its frontmatter. */
const MAX_SKILL_BYTES = 256 * 1024;
/** The most bytes read for a description alone. */
const HEAD_BYTES = 8192;

/** Built-in commands the composer offers next to the skills. None yet: the group exists so a client can render it. */
export const COMPOSER_COMMANDS: readonly ComposerCommand[] = [];

export interface CatalogWorkspace {
  id: string;
  root: string | null;
}

export interface LoadedSkill {
  name: string;
  description: string;
  source: ComposerSkillSource;
  body: string;
  /** The skill's folder, for a file skill (the body may point at files beside it). Never leaves the server's own agent. */
  dir?: string;
}

const oneLine = (s: string) => s.replace(/\s+/g, ' ').trim().slice(0, MAX_DESCRIPTION);

function sourceOf(scope: string): ComposerSkillSource {
  return scope === 'project' ? 'project' : scope === 'plugin' ? 'plugin' : 'user';
}

function fileSkills(ws: CatalogWorkspace, opts: InventoryOptions) {
  const inv = { ...opts, projectDirs: ws.root ? [ws.root] : [] };
  const inventory = capabilityInventory(inv);
  const denied = new Set(resolve(getPolicy(ws.id), inventory, 'workspace-agent').deniedSkills);
  const folders = capabilitySkillFolders(inv);
  return inventory.skills
    .filter((s) => s.harnesses.claude && !denied.has(s.name))
    .flatMap((s) => {
      const f = folders.get(s.name);
      return f ? [{ name: s.name, folder: f }] : [];
    });
}

/** Every skill the Workspace agent can use, name order. `files: false` leaves out the skills in folders (taught only). */
export function catalogSkills(ws: CatalogWorkspace, opts: InventoryOptions = {}, files = true): ComposerSkill[] {
  const out = new Map<string, ComposerSkill>();
  if (files) {
    for (const s of fileSkills(ws, opts)) {
      out.set(s.name, { name: s.name, description: oneLine(descriptionOf(readSkillFile(s.folder, HEAD_BYTES)?.content ?? '')), source: sourceOf(s.folder.scope) });
    }
  }
  for (const v of liveSkills(ws.id)) out.set(v.name, { name: v.name, description: oneLine(v.description), source: 'taught' });
  return [...out.values()].sort((a, b) => a.name.localeCompare(b.name));
}

/** The composer's payload; `version` is a hash of the list, so a client can tell nothing changed. */
export function composerSkills(ws: CatalogWorkspace, opts: InventoryOptions = {}): ComposerSkills {
  const skills = catalogSkills(ws, opts);
  const commands = [...COMPOSER_COMMANDS];
  let h = 5381;
  for (const ch of JSON.stringify([skills, commands])) h = ((h * 33) ^ ch.charCodeAt(0)) >>> 0;
  return { skills, commands, version: h.toString(36) };
}

/** One skill's full instructions by name, or null when the Workspace agent has no such skill (or it is hidden, or its SKILL.md may not be read). */
export function loadCatalogSkill(ws: CatalogWorkspace, name: string, opts: InventoryOptions = {}, files = true): LoadedSkill | null {
  const taught = readSkill(ws.id, name);
  const live = taught ? liveOf(taught.versions) : null;
  if (live) return { name: live.name, description: oneLine(live.description), source: 'taught', body: live.body };
  if (!files) return null;
  const hit = fileSkills(ws, opts).find((s) => s.name === name.trim());
  if (!hit) return null;
  const file = path.join(hit.folder.dir, 'SKILL.md');
  const got = readSkillFile(hit.folder, MAX_SKILL_BYTES);
  if (!got) return null;
  const text = got.content;
  const body = text.replace(/^---\r?\n[\s\S]*?\r?\n---\r?\n?/, '').trim();
  return {
    name: hit.name,
    description: oneLine(descriptionOf(text)),
    source: sourceOf(hit.folder.scope),
    body: got.truncated || body.length > MAX_SKILL_BODY ? `${body.slice(0, MAX_SKILL_BODY)}\n\n[… cut: the skill's SKILL.md is longer, read the rest at ${file}]` : body,
    dir: hit.folder.dir,
  };
}

const SLASH = /^\/([A-Za-z0-9][A-Za-z0-9._:@+-]{0,199})(?:[ \t]+([\s\S]*))?$/;

/** A message that starts with `/skill-name [args]`: the name and what follows, or null. */
export function parseSlash(message: string): { name: string; args: string } | null {
  const m = SLASH.exec(message.trim());
  return m ? { name: m[1]!, args: (m[2] ?? '').trim() } : null;
}

/** `/name args` resolved to a skill, or null (an unknown name is just a message). */
export function resolveSlash(ws: CatalogWorkspace, message: string, opts: InventoryOptions = {}, files = true): { skill: LoadedSkill; args: string } | null {
  const p = parseSlash(message);
  if (!p) return null;
  const skill = loadCatalogSkill(ws, p.name, opts, files);
  return skill ? { skill, args: p.args } : null;
}
