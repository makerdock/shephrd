import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { linkBuiltinSkills } from './builtin-link.ts';

/**
 * Skills the Ideas pipeline cannot run without. They are shipped in this repo (`plugins/claude-code/skills/<name>`, listed in
 * `PLUGIN_SKILLS`) and linked into `~/.claude/skills` by `linkBuiltinSkills`, locally at boot and in a cloud box by
 * `pluginSkillsInstallScript`. There is no other copy: this only links again (it may have been removed) and checks.
 */
export const REQUIRED_USER_SKILLS: readonly string[] = ['awwwards'];

export interface RequiredOptions {
  home?: string;
  /** Claude's config folder (default `$CLAUDE_CONFIG_DIR` or `~/.claude`). */
  claudeDir?: string;
  repoRoot?: string;
}

/** Whether `/<name>` resolves as a user skill: the checkout's copy is linked first, then `SKILL.md` must be readable. */
export function requiredSkillPresent(name: string, opts: RequiredOptions = {}): boolean {
  const home = opts.home ?? os.homedir();
  const claudeDir = opts.claudeDir ?? (opts.home ? path.join(opts.home, '.claude') : (process.env.CLAUDE_CONFIG_DIR ?? path.join(home, '.claude')));
  try {
    linkBuiltinSkills({ names: [name], home, claudeDir, ...(opts.repoRoot ? { repoRoot: opts.repoRoot } : {}) });
  } catch (err) {
    console.error(`[skills] required skill ${name}:`, (err as Error).message);
  }
  return fs.existsSync(path.join(claudeDir, 'skills', name, 'SKILL.md'));
}
