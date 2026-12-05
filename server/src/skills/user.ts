import type { InstalledSkill } from '@shephrd/shared';
import { readRegistry } from './registry.ts';
import { skillsPaths } from './paths.ts';

/** The registry skills a Workspace sees: the enabled ones in `<dataDir>/skills/skills.json` (T2). */
export function userSkills(): InstalledSkill[] {
  return readRegistry(skillsPaths().registry).filter((s) => s.state === 'enabled');
}
