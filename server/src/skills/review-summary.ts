import type { SkillReview } from '@shephrd/shared';
import type { Scan } from './flags.ts';

/**
 * A big skill (1,600 files) must still be reviewable: the review answer lists at most `REVIEW_FILES` files and
 * `REVIEW_CHANGES` changes, picked for the reviewer (what raised a flag first, then the biggest), and says how many
 * there were. SKILL.md is always shown (`readSkillMd`), and the hash covers every file whether it is listed or not.
 */
export const REVIEW_FILES = 200;
export const REVIEW_CHANGES = 200;

const RANK: Record<string, number> = { 'allowed-tools': 0, 'inline-command': 1, symlink: 2, shebang: 3, executable: 4, script: 5, large: 6, 'non-markdown': 7 };

export function summarizeFiles(scan: Scan): Pick<SkillReview, 'files' | 'summary'> {
  const total = scan.files.reduce((n, f) => n + f.size, 0);
  const shown =
    scan.files.length <= REVIEW_FILES
      ? scan.files
      : [...scan.files]
          .sort((a, b) => (a.path === 'SKILL.md' ? -1 : b.path === 'SKILL.md' ? 1 : 0) || (RANK[a.flag?.kind ?? ''] ?? 99) - (RANK[b.flag?.kind ?? ''] ?? 99) || b.size - a.size || (a.path < b.path ? -1 : 1))
          .slice(0, REVIEW_FILES)
          .sort((a, b) => (a.path < b.path ? -1 : a.path > b.path ? 1 : 0));
  return { files: shown, summary: { fileCount: scan.files.length, totalBytes: total, filesShown: shown.length, flagCounts: scan.flagCounts } };
}

export function capChanges(changed: NonNullable<SkillReview['diffFrom']>['changed']) {
  return { changed: changed.slice(0, REVIEW_CHANGES), changedTotal: changed.length };
}
