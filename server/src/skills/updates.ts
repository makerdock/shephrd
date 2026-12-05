import fs from 'node:fs';
import path from 'node:path';
import type { InstalledSkill } from '@shephrd/shared';
import { fetchQuarantine, lsRemote, type RemoteOptions } from './remote.ts';

/**
 * The update checker (D5). The check asks the git remote for the source's current commit
 * (`git ls-remote`, no clone) and, when it moved, reads the skill folder's tree SHA from a throwaway blobless fetch;
 * an equal tree SHA means upstream changed something else in the repo, so nothing is recorded. It writes only
 * `update` on the registry entry. It never fetches into the content store, never changes the pin and never enables
 * anything. Reviewing an update (`GET /skills/:id/review?toRef`) and applying one (`POST /skills/:id/update`) are T2's.
 *
 * T2's registry is reached through `UpdateRegistry` (`SkillsService` implements it, see `registryOf` in routes.ts) so
 * this file owns no storage format.
 */

export interface UpdateRegistry {
  list(): InstalledSkill[];
  get(id: string): InstalledSkill | undefined;
  /** Set or clear `update` on the entry; returns the entry. */
  setUpdate(id: string, update: InstalledSkill['update'] | undefined): Promise<InstalledSkill | undefined>;
}

export interface UpdateDeps {
  registry: UpdateRegistry;
  remote?: RemoteOptions;
  now?: () => number;
}

export class UpdateError extends Error {
  status: number;
  constructor(status: number, message: string) {
    super(message);
    this.status = status;
  }
}

const gitBacked = (s: InstalledSkill): s is InstalledSkill & { source: { repo: string } } =>
  (s.source.kind === 'skills.sh' || s.source.kind === 'github') && !!s.source.repo;

export function createUpdates(deps: UpdateDeps) {
  const now = deps.now ?? Date.now;
  const { registry } = deps;

  /** Look upstream for one skill and record `update` if its folder changed. Never throws on a network failure. */
  async function check(id: string): Promise<InstalledSkill> {
    const skill = registry.get(id);
    if (!skill) throw new UpdateError(404, 'unknown skill');
    if (!gitBacked(skill)) return skill;
    try {
      const sha = await lsRemote(skill.source.repo, skill.source.requestedRef, deps.remote);
      if (!sha) return skill;
      if (sha === skill.source.ref) return (await registry.setUpdate(id, undefined)) ?? skill;
      const { treeSha } = await fetchQuarantine(skill.source.repo, sha, skill.source.path, false, deps.remote);
      if (treeSha && treeSha === skill.source.treeSha) return (await registry.setUpdate(id, undefined)) ?? skill;
      if (skill.update?.ref === sha) return skill; // already recorded
      // `hash` is the upstream tree SHA here: the real content hash is computed at review time.
      return (await registry.setUpdate(id, { ref: sha, hash: treeSha ?? sha, foundAt: now() })) ?? skill;
    } catch {
      return skill; // offline or the repo moved: keep what was known
    }
  }

  async function checkAll(): Promise<void> {
    for (const s of registry.list()) {
      if (!gitBacked(s)) continue;
      await check(s.id);
    }
  }

  return { check, checkAll };
}

export type Updates = ReturnType<typeof createUpdates>;

// ---- the `skills.checkUpdates` setting (default on) and the daily timer ----------------------------------------------

const settingsFile = (dataDir: string) => path.join(dataDir, 'skills', 'settings.json');

export function readCheckUpdates(dataDir: string): boolean {
  try {
    const v = (JSON.parse(fs.readFileSync(settingsFile(dataDir), 'utf8')) as { checkUpdates?: unknown }).checkUpdates;
    return v !== false;
  } catch {
    return true;
  }
}

export function writeCheckUpdates(dataDir: string, on: boolean): void {
  const f = settingsFile(dataDir);
  fs.mkdirSync(path.dirname(f), { recursive: true, mode: 0o700 });
  fs.writeFileSync(`${f}.tmp`, `${JSON.stringify({ checkUpdates: on }, null, 2)}\n`, { mode: 0o600 });
  fs.renameSync(`${f}.tmp`, f);
}

export const DAY_MS = 24 * 60 * 60 * 1000;

/** Check every git-backed skill once a day while `skills.checkUpdates` is on. The first run waits `firstMs`. Returns the stop. */
export function startUpdateTimer(updates: Pick<Updates, 'checkAll'>, dataDir: string, o: { intervalMs?: number; firstMs?: number } = {}): () => void {
  const run = () => {
    if (readCheckUpdates(dataDir)) updates.checkAll().catch(() => {});
  };
  const first = setTimeout(run, o.firstMs ?? 5 * 60_000);
  const every = setInterval(run, o.intervalMs ?? DAY_MS);
  first.unref();
  every.unref();
  return () => {
    clearTimeout(first);
    clearInterval(every);
  };
}
