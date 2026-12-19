import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { PLUGIN_SKILLS } from '../cloud/prework.ts';
import { computedHash } from './hash.ts';

const REPO_ROOT = path.resolve(import.meta.dirname, '../../..');

/**
 * Make each built-in plugin skill (`PLUGIN_SKILLS`, today plan-lens) resolve by its bare name for local Sessions in every
 * Workspace: a symlink `~/.claude/skills/<name>` (and `~/.agents/skills/<name>` for Codex, Devin, OpenCode) to the plugin's
 * folder in this checkout, so the bare name and `shephrd:<name>` are the same files. A link that already points
 * there is left alone, a stale link is repointed, and a real folder that is byte-identical to the repo's (an old managed
 * copy) is replaced by the link. A real folder or file that differs (the user's own copy) is never touched: it wins, with a warning.
 * Returns the paths linked; never throws (a read-only home just logs).
 */
export function linkBuiltinSkills(opts: { repoRoot?: string; home?: string; claudeDir?: string; names?: readonly string[] } = {}): string[] {
  const repoRoot = opts.repoRoot ?? REPO_ROOT;
  const home = opts.home ?? os.homedir();
  const roots = [path.join(opts.claudeDir ?? process.env.CLAUDE_CONFIG_DIR ?? path.join(home, '.claude'), 'skills'), path.join(home, '.agents', 'skills')];
  const linked: string[] = [];
  for (const name of opts.names ?? PLUGIN_SKILLS) {
    const target = path.join(repoRoot, 'plugins', 'claude-code', 'skills', name);
    if (!fs.existsSync(path.join(target, 'SKILL.md'))) continue;
    for (const root of roots) {
      const link = path.join(root, name);
      try {
        const st = fs.lstatSync(link, { throwIfNoEntry: false });
        if (st && !st.isSymbolicLink()) {
          if (!st.isDirectory() || computedHash(link) !== computedHash(target)) {
            console.warn(`[skills] ${link} is not the repo's ${name}; keeping it (remove it to use the repo copy)`);
            continue;
          }
          fs.rmSync(link, { recursive: true }); // identical to the repo copy: nothing is lost
        }
        if (st?.isSymbolicLink() && fs.readlinkSync(link) === target) continue;
        fs.mkdirSync(root, { recursive: true });
        if (st?.isSymbolicLink()) fs.unlinkSync(link);
        fs.symlinkSync(target, link, 'dir');
        linked.push(link);
      } catch (err) {
        console.error(`[skills] could not link built-in skill ${name} into ${root}:`, (err as Error).message);
      }
    }
  }
  return linked;
}
