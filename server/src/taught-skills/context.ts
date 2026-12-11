import { catalogSkills, type CatalogWorkspace, type LoadedSkill } from '../capabilities/skill-catalog.ts';
import { liveSkills } from './store.ts';

/** At most this many skills are listed, one line each: the always-on cost stays a few hundred tokens (a couple of thousand with folder skills). */
const MAX_LISTED = 25;
const MAX_LISTED_WITH_FILES = 80;
const MAX_LINE = 140;
const MAX_LINE_WITH_FILES = 110;

/**
 * The "Skills" section of the Workspace agent's per-turn context: the published skills it can see (its Workspace's and
 * the owner's), name and one-line description only. The body loads on demand with `skill_get`. Drafts never appear.
 * `files`: an orchestrator with no skills of its own (eve) also sees the Workspace's project, user and plugin skills
 * (skill-catalog.ts), taught ones first. Empty string when there are none, so a Workspace without skills pays nothing.
 */
export function skillsContextBlock(workspaceId: string, files?: CatalogWorkspace): string {
  if (files) {
    const all = catalogSkills(files);
    if (!all.length) return '';
    const sorted = [...all.filter((s) => s.source === 'taught'), ...all.filter((s) => s.source !== 'taught')];
    const lines = sorted.slice(0, MAX_LISTED_WITH_FILES).map((s) => `- ${s.name}${s.source === 'taught' ? '' : ` (${s.source})`}${s.description ? ` — ${s.description.slice(0, MAX_LINE_WITH_FILES)}` : ''}`);
    if (sorted.length > MAX_LISTED_WITH_FILES) lines.push(`- … ${sorted.length - MAX_LISTED_WITH_FILES} more: skill_list`);
    return [`## Skills (${all.length}): when a request matches one, skill_get <name> and follow it. A message starting with /name runs that skill`, ...lines].join('\n');
  }
  const live = liveSkills(workspaceId);
  if (!live.length) return '';
  const lines = live.slice(0, MAX_LISTED).map((s) => `- ${s.name} — ${s.description.slice(0, MAX_LINE)}`);
  if (live.length > MAX_LISTED) lines.push(`- … ${live.length - MAX_LISTED} more: skill_list`);
  return [`## Skills the user taught you (${live.length}): skill_get <name> before doing what one covers`, ...lines].join('\n');
}

/** The turn's skill, when the user's message began with `/name [args]`: the body inline, for the model to follow. */
export function skillInvocationBlock(skill: LoadedSkill, args: string): string {
  return [
    `## The user invoked the skill /${skill.name}${args ? '' : ' (no arguments)'}: follow it for this message`,
    ...(skill.dir ? [`(The skill's folder is ${skill.dir}; files it mentions are there.)`] : []),
    '',
    skill.body,
    '',
    args ? `Arguments: ${args}` : 'Arguments: none',
  ].join('\n');
}
