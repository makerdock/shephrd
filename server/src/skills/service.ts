import fs from 'node:fs';
import type { InstalledSkill, SkillImportRequest, SkillReview, SkillsEvent, SkillsOverview, ServerEvent } from '@shephrd/shared';
import { CLOUD_SKILLS } from '../cloud/prework.ts';
import { appendAudit } from './audit.ts';
import { fetchSkill, FetchError, resolveRef, SHA_RE, type FetchOptions, type FetchedSkill } from './fetch.ts';
import { scanSkill } from './flags.ts';
import { capChanges, summarizeFiles } from './review-summary.ts';
import { listFiles } from './hash.ts';
import { syncSkills } from './materialize.ts';
import { skillsPaths, type SkillsPaths } from './paths.ts';
import { readRegistry, writeRegistry } from './registry.ts';
import { gcStore, putStore, storeDir } from './store.ts';
import { createHash } from 'node:crypto';

/**
 * The registry's operations. Every change is serialized (one at a time), appended to the audit log, followed by a sync
 * of the harness folders and announced as a `skills` event. Import fetches and stores; only `enable`, after the caller
 * names the hash it reviewed, links anything.
 */

const SKILL_MD_CAP = 32 * 1024;

/** SKILL.md as plain text for the review sheet, cut at 32 KB. The Mac shows it as text, never rendered. */
function readSkillMd(dir: string): string | undefined {
  try {
    const buf = fs.readFileSync(`${dir}/SKILL.md`).subarray(0, SKILL_MD_CAP);
    return buf.toString('utf8');
  } catch {
    return undefined;
  }
}

export class SkillError extends Error {
  status: number;
  constructor(status: number, message: string) {
    super(message);
    this.status = status;
  }
}

export interface SkillsServiceOptions {
  paths?: SkillsPaths;
  fetch?: FetchOptions;
  emit?: (ev: ServerEvent) => void;
  now?: () => number;
}

const slug = (s: string) => s.toLowerCase().replace(/[^a-z0-9-]+/g, '-');

export class SkillsService {
  readonly paths: SkillsPaths;
  private fetchOpts: FetchOptions;
  private emit: (ev: ServerEvent) => void;
  private now: () => number;
  private tail: Promise<unknown> = Promise.resolve();

  constructor(opts: SkillsServiceOptions = {}) {
    this.paths = opts.paths ?? skillsPaths();
    this.fetchOpts = opts.fetch ?? {};
    this.emit = opts.emit ?? (() => {});
    this.now = opts.now ?? Date.now;
  }

  /** One change at a time. */
  private serial<T>(fn: () => Promise<T> | T): Promise<T> {
    const next = this.tail.then(fn, fn);
    this.tail = next.catch(() => {});
    return next;
  }

  private builtins(): InstalledSkill[] {
    return CLOUD_SKILLS.map((s) => ({
      id: `builtin--${s.name}`,
      name: s.name,
      description: '',
      scope: 'user' as const,
      state: 'enabled' as const,
      source: { kind: 'builtin' as const, repo: s.repo, skillId: s.name, path: s.path, ref: s.ref },
      hash: '',
      cloud: true,
      flags: [],
    }));
  }

  overview(): SkillsOverview {
    return {
      installed: [...this.builtins(), ...readRegistry(this.paths.registry)],
      harnessRoots: {
        claude: { user: ['~/.claude/skills'], project: ['.claude/skills'] },
        codex: { user: ['~/.codex/skills', '~/.agents/skills'], project: ['.agents/skills'] },
        devin: { user: ['~/.config/devin/skills', '~/.config/cognition/skills', '~/.agents/skills'], project: ['.devin/skills', '.cognition/skills', '.agents/skills'] },
      },
      builtAt: this.now(),
    };
  }

  /** The registry's own skills (no built-ins), for the update checker. */
  listInstalled(): InstalledSkill[] {
    return readRegistry(this.paths.registry);
  }

  getInstalled(id: string): InstalledSkill | undefined {
    return readRegistry(this.paths.registry).find((s) => s.id === id);
  }

  /** Record (or clear) what upstream has for a skill. Only `update` changes: never the pin, hash or state, and no audit line. */
  setUpdate(id: string, update: InstalledSkill['update'] | undefined): Promise<InstalledSkill | undefined> {
    return this.serial(() => {
      const all = readRegistry(this.paths.registry);
      const skill = all.find((s) => s.id === id);
      if (!skill) return undefined;
      if (JSON.stringify(skill.update) === JSON.stringify(update)) return skill;
      if (update) skill.update = update;
      else delete skill.update;
      writeRegistry(this.paths.registry, all);
      this.announce();
      return skill;
    });
  }

  private announce(): void {
    const ev: SkillsEvent = { type: 'skills', skills: this.overview() };
    this.emit(ev);
  }

  private audit(by: string, s: Pick<InstalledSkill, 'id' | 'hash'>, action: string): void {
    appendAudit(this.paths.audit, { by, id: s.id, action, hash: s.hash }, this.now());
  }

  /** Save, then re-sync the folders (a tamper found there is saved too). */
  private commit(skills: InstalledSkill[], by: string): InstalledSkill[] {
    writeRegistry(this.paths.registry, skills);
    const r = syncSkills(this.paths, skills, by);
    if (r.changed) writeRegistry(this.paths.registry, r.skills);
    const keep = new Set<string>();
    for (const s of r.skills) {
      keep.add(s.hash);
      if (s.update) keep.add(s.update.hash);
    }
    gcStore(this.paths.store, keep);
    this.announce();
    return r.skills;
  }

  /** Re-check every enabled skill against the store and link it (server start). */
  sync(by = 'system'): void {
    void this.serial(() => {
      const skills = readRegistry(this.paths.registry);
      if (skills.length === 0) return;
      const r = syncSkills(this.paths, skills, by);
      if (r.changed) {
        writeRegistry(this.paths.registry, r.skills);
        this.announce();
      }
    });
  }

  private find(id: string): InstalledSkill {
    if (id.startsWith('builtin--')) throw new SkillError(400, 'a built-in skill cannot be changed here');
    const s = readRegistry(this.paths.registry).find((x) => x.id === id);
    if (!s) throw new SkillError(404, 'no such skill');
    return s;
  }

  private async fetchOne(src: { repo: string; skillId?: string; path?: string; ref?: string }): Promise<FetchedSkill> {
    try {
      return await fetchSkill(src, this.fetchOpts);
    } catch (err) {
      if (err instanceof FetchError) throw new SkillError(400, err.message);
      throw err;
    }
  }

  async import(req: SkillImportRequest, by: string): Promise<InstalledSkill> {
    const src = req?.source as { repo?: unknown; skillId?: unknown; path?: unknown; ref?: unknown } | undefined;
    if (!src || typeof src !== 'object' || 'workspaceId' in src) throw new SkillError(400, 'expected {source: {repo, skillId | path, ref?}}');
    if (typeof src.repo !== 'string') throw new SkillError(400, 'source.repo is required');
    for (const k of ['skillId', 'path', 'ref'] as const) if (src[k] !== undefined && typeof src[k] !== 'string') throw new SkillError(400, `source.${k} must be a string`);
    let repo = src.repo;
    let skillId = src.skillId as string | undefined;
    // A skills.sh id: owner/repo/skillId.
    const parts = repo.split('/');
    if (parts.length === 3 && !skillId && src.path === undefined) {
      repo = `${parts[0]}/${parts[1]}`;
      skillId = parts[2];
    }
    const path = src.path as string | undefined;
    const requestedRef = src.ref as string | undefined;
    return this.serial(async () => {
      const f = await this.fetchOne({ repo, skillId, path, ref: requestedRef });
      const id = `${slug(repo.replace('/', '--'))}--${f.name}`;
      const existing = readRegistry(this.paths.registry).find((s) => s.id === id);
      if (existing && existing.state === 'enabled') {
        fs.rmSync(f.dir, { recursive: true, force: true });
        throw new SkillError(409, 'already installed and enabled; use update to move it');
      }
      const folder = putStore(this.paths.store, f.hash, f.dir);
      const scan = scanSkill(folder);
      const skill: InstalledSkill = {
        id,
        name: f.name,
        description: f.description,
        scope: 'user',
        state: 'pending-review',
        source: {
          kind: skillId && parts.length === 3 ? 'skills.sh' : 'github',
          repo,
          ...(skillId ? { skillId } : {}),
          path: f.path,
          ref: f.ref,
          treeSha: f.treeSha,
          ...(requestedRef && !SHA_RE.test(requestedRef) ? { requestedRef } : {}),
        },
        hash: f.hash,
        cloud: true,
        flags: scan.flags,
        ...(existing?.audits ? { audits: existing.audits } : {}),
      };
      const rest = readRegistry(this.paths.registry).filter((s) => s.id !== id);
      this.commit([...rest, skill], by);
      this.audit(by, skill, 'import');
      return skill;
    });
  }

  /**
   * T6: adopt a folder staged by `copy.ts` (a Workspace's project skill) as a `pending-review` skill. Same quarantine as a
   * fetched one: stored by hash, nothing linked until a review of this exact hash enables it. `dir` is moved into the store.
   */
  importLocal(skill: Omit<InstalledSkill, 'state' | 'cloud' | 'flags' | 'scope'>, dir: string, by: string): Promise<InstalledSkill> {
    return this.serial(() => {
      const existing = readRegistry(this.paths.registry).find((s) => s.id === skill.id);
      if (existing && existing.state === 'enabled') {
        fs.rmSync(dir, { recursive: true, force: true });
        throw new SkillError(409, 'already installed and enabled; remove it first to import a newer copy');
      }
      const folder = putStore(this.paths.store, skill.hash, dir);
      const next: InstalledSkill = { ...skill, scope: 'user', state: 'pending-review', cloud: true, flags: scanSkill(folder).flags };
      const rest = readRegistry(this.paths.registry).filter((s) => s.id !== skill.id);
      this.commit([...rest, next], by);
      this.audit(by, next, 'import');
      return next;
    });
  }

  /** Files and flags of the stored version; with `toRef`, of that commit instead, and what changed against the stored one. */
  review(id: string, toRef?: string): Promise<SkillReview> {
    return this.serial(async () => {
      const skill = this.find(id);
      if (toRef === undefined) {
        const dir = storeDir(this.paths.store, skill.hash);
        const scan = scanSkill(dir);
        return { skill, ...summarizeFiles(scan), flags: scan.flags, skillMd: readSkillMd(dir) };
      }
      const next = await this.fetchUpdate(skill, toRef);
      const folder = putStore(this.paths.store, next.hash, next.dir);
      const scan = scanSkill(folder);
      const was = new Map(listFiles(storeDir(this.paths.store, skill.hash)).map((f) => [f.path, fileDigest(f.abs)]));
      const now = new Map(listFiles(folder).map((f) => [f.path, fileDigest(f.abs)]));
      const changed: NonNullable<SkillReview['diffFrom']>['changed'] = [];
      for (const [p, d] of now) if (!was.has(p)) changed.push({ path: p, status: 'added' });
      else if (was.get(p) !== d) changed.push({ path: p, status: 'modified' });
      for (const p of was.keys()) if (!now.has(p)) changed.push({ path: p, status: 'removed' });
      // Kept in the store until the next sync's gc unless an update lands on it.
      return { skill: { ...skill, update: { ref: next.ref, hash: next.hash, foundAt: this.now() } }, ...summarizeFiles(scan), flags: scan.flags, skillMd: readSkillMd(folder), diffFrom: { ref: skill.source.ref, hash: skill.hash, ...capChanges(changed) } };
    });
  }

  private async fetchUpdate(skill: InstalledSkill, toRef: string): Promise<FetchedSkill> {
    if (!skill.source.repo) throw new SkillError(400, 'this skill has no upstream to update from');
    let ref: string;
    try {
      ref = await resolveRef(skill.source.repo, toRef, this.fetchOpts);
    } catch (err) {
      throw err instanceof FetchError ? new SkillError(400, err.message) : err;
    }
    const f = await this.fetchOne({ repo: skill.source.repo, path: skill.source.path, ref });
    if (f.name !== skill.name) {
      fs.rmSync(f.dir, { recursive: true, force: true });
      throw new SkillError(409, 'the skill changed its name upstream; import it as a new skill');
    }
    return f;
  }

  async enable(id: string, reviewedHash: unknown, cloud: unknown, by: string): Promise<InstalledSkill> {
    if (typeof reviewedHash !== 'string') throw new SkillError(400, 'reviewedHash is required');
    if (cloud !== undefined && typeof cloud !== 'boolean') throw new SkillError(400, 'cloud must be a boolean');
    return this.serial(() => {
      const skill = this.find(id);
      if (reviewedHash !== skill.hash) throw new SkillError(409, 'the skill changed since it was reviewed; review it again');
      const next: InstalledSkill = { ...skill, state: 'enabled', cloud: cloud ?? skill.cloud, reviewedHash, reviewedAt: this.now(), reviewedBy: by };
      delete next.collision;
      const all = readRegistry(this.paths.registry).map((s) => (s.id === id ? next : s));
      const saved = this.commit(all, by).find((s) => s.id === id)!;
      if (saved.state !== 'enabled') throw new SkillError(409, saved.collision ?? 'could not enable');
      this.audit(by, saved, 'enable');
      return saved;
    });
  }

  disable(id: string, by: string): Promise<InstalledSkill> {
    return this.serial(() => {
      const skill = this.find(id);
      const all = readRegistry(this.paths.registry).map((s) => (s.id === id ? { ...s, state: 'disabled' as const } : s));
      const saved = this.commit(all, by).find((s) => s.id === id)!;
      this.audit(by, skill, 'disable');
      return saved;
    });
  }

  async update(id: string, toRef: unknown, reviewedHash: unknown, by: string): Promise<InstalledSkill> {
    if (typeof toRef !== 'string' || typeof reviewedHash !== 'string') throw new SkillError(400, 'expected {toRef, reviewedHash}');
    return this.serial(async () => {
      const skill = this.find(id);
      if (skill.state === 'pending-review') throw new SkillError(409, 'review and enable it first');
      const f = await this.fetchUpdate(skill, toRef);
      if (f.hash !== reviewedHash) {
        fs.rmSync(f.dir, { recursive: true, force: true });
        throw new SkillError(409, 'that version is not the one you reviewed; review it again');
      }
      const folder = putStore(this.paths.store, f.hash, f.dir);
      const next: InstalledSkill = {
        ...skill,
        description: f.description,
        source: { ...skill.source, ref: f.ref, treeSha: f.treeSha, path: f.path },
        hash: f.hash,
        reviewedHash: f.hash,
        reviewedAt: this.now(),
        reviewedBy: by,
        flags: scanSkill(folder).flags,
      };
      delete next.update;
      delete next.collision;
      const all = readRegistry(this.paths.registry).map((s) => (s.id === id ? next : s));
      const saved = this.commit(all, by).find((s) => s.id === id)!;
      this.audit(by, saved, 'update');
      return saved;
    });
  }

  remove(id: string, by: string): Promise<SkillsOverview> {
    return this.serial(() => {
      const skill = this.find(id);
      this.commit(readRegistry(this.paths.registry).filter((s) => s.id !== id), by);
      this.audit(by, skill, 'remove');
      return this.overview();
    });
  }
}

function fileDigest(abs: string): string {
  return createHash('sha256').update(fs.readFileSync(abs)).digest('hex');
}
