import { liveSkills } from './store.ts';

/** At most this many skills are listed, one line each: the always-on cost stays a few hundred tokens. */
const MAX_LISTED = 25;
const MAX_LINE = 140;

/**
 * The "Skills" section of the Workspace agent's per-turn context: the published skills it can see (its Workspace's and
 * the owner's), name and one-line description only. The body loads on demand with `skill_get`. Drafts never appear.
 * Empty string when there are none, so a Workspace without skills pays nothing.
 */
export function skillsContextBlock(workspaceId: string): string {
  const live = liveSkills(workspaceId);
  if (!live.length) return '';
  const lines = live.slice(0, MAX_LISTED).map((s) => `- ${s.name} — ${s.description.slice(0, MAX_LINE)}`);
  if (live.length > MAX_LISTED) lines.push(`- … ${live.length - MAX_LISTED} more: skill_list`);
  return [`## Skills the user taught you (${live.length}): skill_get <name> before doing what one covers`, ...lines].join('\n');
}
