import { catalogSkills, loadCatalogSkill, type CatalogWorkspace } from '../capabilities/skill-catalog.ts';
import type { Fleet } from '../fleet.ts';
import { requestApproval } from './approval.ts';
import { liveOf, listSkills, pendingOf, readSkill, saveVersion, SkillError, type SkillVersion } from './store.ts';

/**
 * The Workspace agent's skill tools (`skill_save`, `skill_list`, `skill_get`, `skill_publish`), pure of any driver:
 * orchestrator-tools.ts wraps each in a tool def. `workspaceId` is the trusted one from the tool context. The model
 * never names a scope: writes go to its own Workspace, reads to its own Workspace plus the owner's.
 */

export const SKILL_TOOL_HELP =
  'Skills are instructions the user teaches you in chat ("from now on, when I ask for X, do Y"). `skill_save` them with the user: draft the name, a one-line description and the markdown body, then save. The first version is live at once; a later version of the same skill stays a draft until the user approves it on a "Needs you" card (the current version stays in force). Only published skills are listed in your context; load one with `skill_get`.';

/** What the model reads back for one version. `body` only when asked for. */
function compact(v: SkillVersion, withBody = false) {
  return {
    name: v.name,
    version: v.version,
    status: v.status,
    scope: v.scope === '' ? 'owner' : 'this Workspace',
    description: v.description,
    ...(withBody ? { body: v.body } : {}),
    ...(v.approvedAt ? { approvedBy: v.approvedBy, approvedAt: new Date(v.approvedAt).toISOString() } : {}),
  };
}

export async function skillSave(fleet: Fleet, workspaceId: string, input: { name: string; description: string; body: string }, by = 'workspace agent') {
  const { skill, first, replaced } = saveVersion({ scope: workspaceId, name: input.name, description: input.description, body: input.body, createdBy: by });
  if (first) return { ...compact(skill), note: 'Saved and live: it is listed in your context from the next turn.' };
  const card = await requestApproval(fleet, workspaceId, skill, replaced);
  return { ...compact(skill), approval: card, note: `Saved as a draft: a "Needs you" card asks the user to approve v${skill.version}. The previous version stays in force until they do. Do not ask in chat.` };
}

function taughtList(workspaceId: string) {
  return listSkills(workspaceId).map((s) => ({ name: s.name, description: s.description, scope: s.scope === '' ? 'owner' : 'this Workspace', live: s.live, draft: s.draft, versions: s.versions }));
}

/**
 * `files`: the Workspace too, for an orchestrator with no skills of its own (eve): the project, user and plugin skills
 * in folders are listed after the taught ones, with their `source` and no version.
 */
export function skillList(workspaceId: string): ReturnType<typeof taughtList>;
export function skillList(workspaceId: string, files: CatalogWorkspace | undefined): (ReturnType<typeof taughtList>[number] | { name: string; description: string; source: string })[];
export function skillList(workspaceId: string, files?: CatalogWorkspace) {
  const taught = taughtList(workspaceId);
  if (!files) return taught;
  const names = new Set(taught.map((t) => t.name));
  return [...taught, ...catalogSkills(files).filter((c) => c.source !== 'taught' && !names.has(c.name)).map((c) => ({ name: c.name, description: c.description, source: c.source }))];
}

/** The live body by name; `version` reads a specific one (a draft included) for editing. */
export function skillGet(workspaceId: string, name: string, version?: number): ReturnType<typeof taughtGet>;
export function skillGet(workspaceId: string, name: string, version: number | undefined, files: CatalogWorkspace | undefined): ReturnType<typeof taughtGet> | { name: string; source: string; description: string; body: string; folder?: string };
export function skillGet(workspaceId: string, name: string, version?: number, files?: CatalogWorkspace) {
  const found = readSkill(workspaceId, name);
  if ((!found || (version === undefined && !liveOf(found.versions))) && files) {
    const f = loadCatalogSkill(files, name);
    if (f) return { name: f.name, source: f.source, description: f.description, body: f.body, ...(f.dir ? { folder: f.dir } : {}) };
  }
  return taughtGet(found, name, version);
}

function taughtGet(found: ReturnType<typeof readSkill>, name: string, version?: number) {
  if (!found) throw new SkillError(`No skill "${name}". Call skill_list.`);
  const pick = version === undefined ? liveOf(found.versions) : found.versions.find((v) => v.version === version);
  if (!pick) throw new SkillError(version === undefined ? `"${name}" has no published version yet; ask for version ${found.versions[0]!.version} to read the draft.` : `"${name}" has no version ${version}.`);
  const draft = pendingOf(found.versions);
  return { ...compact(pick, true), ...(draft && draft.version !== pick.version ? { pendingDraft: draft.version } : {}) };
}

/**
 * `skill_publish`: ask for a draft to go live. The agent cannot publish a later version itself: this (re)raises the
 * approval card. A skill with nothing waiting says so.
 */
export async function skillPublish(fleet: Fleet, workspaceId: string, name: string, version?: number) {
  const found = readSkill(workspaceId, name);
  if (!found || found.scope !== workspaceId) throw new SkillError(`No skill "${name}" in this Workspace to publish. Call skill_list.`);
  const draft = version === undefined ? pendingOf(found.versions) : found.versions.find((v) => v.version === version);
  if (!draft) throw new SkillError(`"${name}" has no draft waiting; it is live at v${liveOf(found.versions)?.version ?? '?'}.`);
  if (draft.status === 'published') return { ...compact(draft), note: 'Already live.' };
  if (draft.status === 'rejected') throw new SkillError(`${name} v${draft.version} was rejected. Save a new version to try again.`);
  const card = await requestApproval(fleet, workspaceId, draft);
  return { ...compact(draft), approval: card, note: 'Waiting for the user: the "Needs you" card asks them to approve it. It goes live when they do.' };
}
