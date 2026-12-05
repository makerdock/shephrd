/**
 * What a skill import may weigh. Defaults fit big skills (a 36 MB, 1,600-file one); an operator tightens or loosens them
 * with `SHEPHRD_SKILL_MAX_BYTES`, `SHEPHRD_SKILL_MAX_FILES` and `SHEPHRD_SKILL_MAX_FILE_BYTES` (read on every import, so a
 * change needs no restart). A bad value (not a whole number ≥ 1) is ignored; each is also clamped to a hard ceiling so a typo
 * can't turn the check off. Symlinks, path rules, review-before-enable and hash pinning don't depend on these.
 */
export interface SkillLimits {
  /** Everything in the skill. */
  bytes: number;
  files: number;
  /** One file. */
  fileBytes: number;
}

const MB = 1024 * 1024;
export const DEFAULT_LIMITS: SkillLimits = { bytes: 64 * MB, files: 5000, fileBytes: 8 * MB };
const CEILING: SkillLimits = { bytes: 1024 * MB, files: 50_000, fileBytes: 256 * MB };

function pick(raw: string | undefined, fallback: number, ceiling: number): number {
  if (raw === undefined || !/^\d+$/.test(raw.trim())) return fallback;
  const n = Number(raw);
  return n >= 1 ? Math.min(n, ceiling) : fallback;
}

export function skillLimits(env: NodeJS.ProcessEnv = process.env): SkillLimits {
  return {
    bytes: pick(env.SHEPHRD_SKILL_MAX_BYTES, DEFAULT_LIMITS.bytes, CEILING.bytes),
    files: pick(env.SHEPHRD_SKILL_MAX_FILES, DEFAULT_LIMITS.files, CEILING.files),
    fileBytes: pick(env.SHEPHRD_SKILL_MAX_FILE_BYTES, DEFAULT_LIMITS.fileBytes, CEILING.fileBytes),
  };
}

const human = (n: number) => (n >= MB ? `${Math.round((n / MB) * 10) / 10} MB` : `${Math.round(n / 1024)} KB`);

/** The reason a skill of this size is refused, or null. `largest` is the biggest single file (path, bytes). */
export function overLimit(l: SkillLimits, files: number, bytes: number, largest?: { path: string; size: number }): string | null {
  if (files > l.files) return `the skill has ${files} files; the limit is ${l.files} (SHEPHRD_SKILL_MAX_FILES)`;
  if (largest && largest.size > l.fileBytes) return `${largest.path} is ${human(largest.size)}; the per-file limit is ${human(l.fileBytes)} (SHEPHRD_SKILL_MAX_FILE_BYTES)`;
  if (bytes > l.bytes) return `the skill is ${human(bytes)}; the limit is ${human(l.bytes)} (SHEPHRD_SKILL_MAX_BYTES)`;
  return null;
}
