import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import type { InstalledSkill, SkillReview, SkillUpdateRequest } from '@shephrd/shared';
import { fetchQuarantine, lsRemote, SHA_RE, type RemoteFile, type RemoteOptions } from './remote.ts';

/**
 * The update checker (D5) and the on-demand update diff. The check asks the git remote for the source's current commit
 * (`git ls-remote`, no clone) and, when it moved, reads the skill folder's tree SHA from a throwaway blobless fetch;
 * an equal tree SHA means upstream changed something else in the repo, so nothing is recorded. It writes only
 * `update` on the registry entry. It never fetches into the content store, never changes the pin and never enables
 * anything: applying an update is `applyUpdate`, which needs a review of the exact new hash and leaves the new version
 * `pending-review` while the old pin stays as it was.
 *
 * T2's registry is reached through `UpdateRegistry` (the functions T2 exports) so this file owns no storage format.
 */

export interface UpdateRegistry {
  list(): InstalledSkill[];
  get(id: string): InstalledSkill | undefined;
  /** Set or clear `update` on the entry; returns the entry. */
  setUpdate(id: string, update: InstalledSkill['update'] | undefined): InstalledSkill | undefined;
  /**
   * Put the verified new version into the content store as pending-review next to the old pin, which keeps its state until
   * the new one is enabled. Returns the entry as the registry now holds it.
   */
  stageUpdate(id: string, next: { ref: string; hash: string; treeSha?: string; files: RemoteFile[] }): InstalledSkill;
  /** sha256 of each file of the stored content under `hash` (CRLF→LF), by path. */
  storedFiles(hash: string): Map<string, string> | undefined;
  /** T2's `skills/hash.ts` `computedHash` over fetched files. */
  computeHash(files: RemoteFile[]): string;
  /** T2's review for `id` without a diff. */
  review(id: string): SkillReview | undefined;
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

const sha256 = (b: Buffer): string => crypto.createHash('sha256').update(b.toString('utf8').replace(/\r\n/g, '\n')).digest('hex');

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
      if (sha === skill.source.ref) return registry.setUpdate(id, undefined) ?? skill;
      const { treeSha } = await fetchQuarantine(skill.source.repo, sha, skill.source.path, false, deps.remote);
      if (treeSha && treeSha === skill.source.treeSha) return registry.setUpdate(id, undefined) ?? skill;
      // `hash` is the upstream tree SHA here: the real content hash is computed at review time.
      return registry.setUpdate(id, { ref: sha, hash: treeSha ?? sha, foundAt: now() }) ?? skill;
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

  /** `GET /skills/:id/review?to=<sha>`: T2's review plus `diffFrom`, fetching `to` into quarantine on demand. */
  async function reviewWithDiff(id: string, to: string): Promise<SkillReview> {
    const base = registry.review(id);
    if (!base) throw new UpdateError(404, 'unknown skill');
    const skill = base.skill;
    if (!gitBacked(skill)) throw new UpdateError(400, 'skill has no upstream');
    if (!SHA_RE.test(to)) throw new UpdateError(400, 'to must be a 40-hex commit SHA');
    const target = await fetchTarget(skill, to);
    const old = registry.storedFiles(skill.hash) ?? new Map<string, string>();
    const next = new Map(target.files.map((f) => [f.path, sha256(f.content)]));
    const changed: NonNullable<SkillReview['diffFrom']>['changed'] = [];
    for (const [p, h] of next) {
      const before = old.get(p);
      if (before === undefined) changed.push({ path: p, status: 'added' });
      else if (before !== h) changed.push({ path: p, status: 'modified' });
    }
    for (const p of old.keys()) if (!next.has(p)) changed.push({ path: p, status: 'removed' });
    changed.sort((a, b) => (a.path < b.path ? -1 : a.path > b.path ? 1 : 0));
    return { ...base, diffFrom: { ref: to, hash: registry.computeHash(target.files), changed } };
  }

  async function fetchTarget(skill: InstalledSkill & { source: { repo: string } }, sha: string) {
    try {
      return await fetchQuarantine(skill.source.repo, sha, skill.source.path, true, deps.remote);
    } catch {
      throw new UpdateError(502, 'could not fetch that commit');
    }
  }

  /** `POST /skills/:id/update`: 409 unless `reviewedHash` is the hash of what `toRef` really contains. */
  async function applyUpdate(id: string, req: SkillUpdateRequest): Promise<InstalledSkill> {
    const skill = registry.get(id);
    if (!skill) throw new UpdateError(404, 'unknown skill');
    if (!gitBacked(skill)) throw new UpdateError(400, 'skill has no upstream');
    if (typeof req?.toRef !== 'string' || !SHA_RE.test(req.toRef)) throw new UpdateError(400, 'toRef must be a 40-hex commit SHA');
    if (typeof req.reviewedHash !== 'string') throw new UpdateError(400, 'reviewedHash required');
    const target = await fetchTarget(skill, req.toRef);
    const hash = registry.computeHash(target.files);
    if (hash !== req.reviewedHash) throw new UpdateError(409, 'reviewedHash does not match the content at toRef');
    return registry.stageUpdate(id, { ref: req.toRef, hash, treeSha: target.treeSha, files: target.files });
  }

  return { check, checkAll, reviewWithDiff, applyUpdate };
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
