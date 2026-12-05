import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import type { InstalledSkill, SkillCopyRequest, SkillCopyResult, SkillImportRequest, Workspace } from '@shephrd/shared';
import { originDefault, originRepo } from '../cloud/repo.ts';
import { defaultGhRunner, type GhRunner } from '../github/gh.ts';
import { git } from '../worktrees/git.ts';
import { appendAudit } from './audit.ts';
import { REPO_RE, SHA_RE, SKILL_NAME_RE } from './fetch.ts';
import { type SkillLimits, overLimit, skillLimits } from './limits.ts';
import { computedHash } from './hash.ts';
import { LockError, lockEntry, lockWith, LOCK_FILE, type LockEntry } from './lockfile.ts';
import { DIRS, descriptionOf } from './project-scan.ts';
import { readRegistry } from './registry.ts';
import { SkillError, type SkillsService } from './service.ts';
import { storeDir, verifyStore } from './store.ts';

/**
 * T6: the two ways a skill leaves its place (docs/API.md "Skills"). (A) `importWorkspace`: a Workspace's project skill
 * becomes a `pending-review` registry skill, the same quarantine as a fetched one. (B) `copySkill`: a project or user
 * skill is written, as a real copy (never a symlink: a link into a local store means nothing in git), into another
 * Workspace's repo, either as a branch + PR (`pr`, D1's default; pushed and opened only from this explicit route) or as
 * untracked files listed in `.git/info/exclude` (`local`). Source files are read with the registry's limits and
 * symlinks are refused; nothing is executed and no file content is logged. A failure leaves no worktree and no
 * half-written folder.
 */

type Fleetish = { state: { workspaces: Workspace[] } };

export interface CopyDeps {
  service: SkillsService;
  fleet: Fleetish;
  /** `gh` runner (tests record its args). */
  gh?: GhRunner;
  /** The target's GitHub `owner/repo` from `origin`, or null. */
  repoOf?: (root: string) => Promise<string | null>;
  now?: () => number;
}

const COPY_DIRS = ['.claude/skills', '.agents/skills'] as const;
/** A folder name that is one safe path segment. */
const FOLDER_RE = /^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/;
const run = async (cwd: string, args: string[], timeout?: number) => git(cwd, args, timeout);
const slug = (s: string) => s.toLowerCase().replace(/[^a-z0-9-]+/g, '-');

/** A one-line, token-free reason from a failed git/gh call. */
function why(err: unknown): string {
  const e = err as { stderr?: unknown; message?: unknown };
  const text = String(e.stderr || e.message || 'failed').trim().split('\n').find((l) => l.trim()) ?? 'failed';
  return text.replace(/:\/\/[^@/\s]+@/g, '://***@').replace(/\b(gh[pousr]_|github_pat_)\w+/g, '***').slice(0, 300);
}

const inside = (p: string, root: string) => p === root || p.startsWith(root + path.sep);

function realOrNull(p: string): string | null {
  try {
    return fs.realpathSync(p);
  } catch {
    return null;
  }
}

/** Copy `src` into a fresh temp folder: regular files only, no `.git`, the registry's limits, symlinks refused. */
export function stageFolder(src: string, limits: SkillLimits = skillLimits()): { dir: string; hash: string; files: string[] } {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'shephrd-skillcopy-src-'));
  const dir = path.join(tmp, 'skill');
  const files: string[] = [];
  let bytes = 0;
  try {
    fs.mkdirSync(dir);
    const walk = (from: string, to: string) => {
      for (const e of fs.readdirSync(from, { withFileTypes: true })) {
        if (e.name === '.git') continue;
        const a = path.join(from, e.name);
        const st = fs.lstatSync(a);
        if (st.isSymbolicLink()) throw new SkillError(400, `${path.relative(src, a)} is a symlink; a skill with links is not copied`);
        if (st.isDirectory()) {
          fs.mkdirSync(path.join(to, e.name));
          walk(a, path.join(to, e.name));
        } else if (st.isFile()) {
          bytes += st.size;
          const over = overLimit(limits, files.length + 1, bytes, { path: path.relative(src, a), size: st.size });
          if (over) throw new SkillError(400, over);
          fs.copyFileSync(a, path.join(to, e.name));
          fs.chmodSync(path.join(to, e.name), st.mode & 0o111 ? 0o755 : 0o644);
          files.push(path.relative(dir, path.join(to, e.name)).split(path.sep).join('/'));
        } else throw new SkillError(400, `${path.relative(src, a)} is not a regular file`);
      }
    };
    walk(src, dir);
    if (!files.includes('SKILL.md')) throw new SkillError(400, 'the folder has no SKILL.md');
    return { dir, hash: computedHash(dir), files: files.sort() };
  } catch (err) {
    fs.rmSync(tmp, { recursive: true, force: true });
    throw err;
  }
}

export interface Located {
  dir: (typeof DIRS)[number]['dir'];
  abs: string;
  root: string;
}

/** The project skill's folder in a checkout: first of the five folders holding it, never a link, never outside the root. */
export function locateProjectSkill(rootIn: string, name: string): Located {
  if (!FOLDER_RE.test(name)) throw new SkillError(400, 'bad skill name');
  const root = realOrNull(rootIn);
  if (!root) throw new SkillError(404, 'the Workspace folder is not readable');
  for (const { dir } of DIRS) {
    const base = realOrNull(path.join(root, dir));
    if (!base || !inside(base, root)) continue;
    const abs = path.join(base, name);
    try {
      const st = fs.lstatSync(abs);
      if (st.isSymbolicLink()) throw new SkillError(400, `${dir}/${name} is a symlink; it is not copied`);
      if (st.isDirectory() && fs.lstatSync(path.join(abs, 'SKILL.md')).isFile()) return { dir, abs, root };
    } catch (err) {
      if (err instanceof SkillError) throw err;
    }
  }
  throw new SkillError(404, `no project skill named ${name} in this Workspace`);
}

export class SkillCopier {
  private service: SkillsService;
  private fleet: Fleetish;
  private gh: GhRunner;
  private repoOf: (root: string) => Promise<string | null>;
  private now: () => number;
  /** One copy per target checkout at a time. */
  private busy = new Map<string, Promise<unknown>>();

  constructor(deps: CopyDeps) {
    this.service = deps.service;
    this.fleet = deps.fleet;
    this.gh = deps.gh ?? defaultGhRunner;
    this.repoOf = deps.repoOf ?? originRepo;
    this.now = deps.now ?? Date.now;
  }

  private workspace(id: unknown): Workspace {
    if (typeof id !== 'string') throw new SkillError(400, 'a Workspace id is required');
    const ws = this.fleet.state.workspaces.find((w) => w.id === id);
    if (!ws) throw new SkillError(404, 'no such Workspace');
    if (!ws.root) throw new SkillError(400, `${ws.name} has no folder`);
    return ws;
  }

  private audit(by: string, id: string, hash: string, action: string): void {
    appendAudit(this.service.paths.audit, { by, id, action, hash }, this.now());
  }

  /** The commit a tracked skill folder is at (HEAD of the checkout), or '' for one that is not tracked. */
  private async headIfTracked(root: string, rel: string): Promise<string> {
    try {
      if (!(await run(root, ['ls-files', '--', rel])).trim()) return '';
      const head = (await run(root, ['rev-parse', 'HEAD'])).trim();
      return SHA_RE.test(head) ? head : '';
    } catch {
      return '';
    }
  }

  /** (A) `POST /api/skills/import` with a Workspace source. */
  async importWorkspace(req: SkillImportRequest, by: string): Promise<InstalledSkill> {
    const src = req?.source as { workspaceId?: unknown; name?: unknown } | undefined;
    if (!src || typeof src.name !== 'string') throw new SkillError(400, 'expected {source: {workspaceId, name}}');
    const ws = this.workspace(src.workspaceId);
    const found = locateProjectSkill(ws.root!, src.name);
    if (!SKILL_NAME_RE.test(src.name)) throw new SkillError(400, 'the skill’s name must be lowercase letters, digits and dashes to be imported');
    const staged = stageFolder(found.abs);
    const rel = `${found.dir}/${src.name}`;
    try {
      const ref = await this.headIfTracked(found.root, rel);
      const id = `workspace--${slug(ws.id)}--${src.name}`;
      const description = descriptionOf(fs.readFileSync(path.join(staged.dir, 'SKILL.md'), 'utf8'));
      return await this.service.importLocal(
        { id, name: src.name, description, source: { kind: 'workspace', workspaceId: ws.id, path: rel, ref }, hash: staged.hash },
        staged.dir,
        by,
      );
    } finally {
      fs.rmSync(path.dirname(staged.dir), { recursive: true, force: true });
    }
  }

  /** (B) `POST /api/skills/copy`. */
  async copy(req: SkillCopyRequest, by: string): Promise<SkillCopyResult> {
    const body = req as Partial<SkillCopyRequest> | undefined;
    if (!body || typeof body !== 'object') throw new SkillError(400, 'expected a copy request');
    if (body.mode !== 'pr' && body.mode !== 'local') throw new SkillError(400, 'mode must be "pr" or "local"');
    if (!Array.isArray(body.dirs) || body.dirs.length === 0 || !body.dirs.every((d) => (COPY_DIRS as readonly string[]).includes(d))) {
      throw new SkillError(400, 'dirs must list .claude/skills and/or .agents/skills');
    }
    const dirs = [...new Set(body.dirs)] as (typeof COPY_DIRS)[number][];
    const target = this.workspace(body.toWorkspaceId);
    const targetRoot = realOrNull(target.root!);
    if (!targetRoot) throw new SkillError(404, `${target.name}’s folder is not readable`);
    const from = body.from;
    if (!from || typeof from !== 'object') throw new SkillError(400, 'from is required');

    // Source: a project skill of a Workspace, or an enabled/reviewed registry skill. Both end up as a staged folder.
    let staged: ReturnType<typeof stageFolder>;
    let name: string;
    let id: string;
    let provenance: Partial<LockEntry> | undefined;
    let reviewedBy: string | undefined;
    let origin: string;
    if (from.kind === 'project') {
      const ws = this.workspace(from.workspaceId);
      const found = locateProjectSkill(ws.root!, from.name);
      name = from.name;
      id = `project:${ws.id}/${name}`;
      staged = stageFolder(found.abs);
      origin = `the project skill \`${found.dir}/${name}\` of Workspace “${ws.name}”`;
      const lock = lockEntry(found.root, name);
      // A lock entry only describes the files when they still hash to what it recorded.
      if (lock?.source && lock.commit && lock.skillPath && (!lock.computedHash || lock.computedHash === staged.hash)) provenance = lock;
    } else if (from.kind === 'user') {
      const skill = typeof from.id === 'string' ? readRegistry(this.service.paths.registry).find((s) => s.id === from.id) : undefined;
      if (!skill) throw new SkillError(404, 'no such skill');
      if (!skill.reviewedHash || skill.reviewedHash !== skill.hash) throw new SkillError(409, 'review the skill in Shephrd before copying it into a repo');
      if (!verifyStore(this.service.paths.store, skill.hash)) throw new SkillError(409, 'the stored copy no longer matches its hash; re-import it');
      name = skill.name;
      id = skill.id;
      reviewedBy = skill.reviewedBy;
      staged = stageFolder(storeDir(this.service.paths.store, skill.hash));
      origin = `the Shephrd skill \`${skill.id}\``;
      const s = skill.source;
      if ((s.kind === 'github' || s.kind === 'skills.sh') && s.repo && REPO_RE.test(s.repo) && SHA_RE.test(s.ref)) {
        provenance = { source: s.repo, commit: s.ref, skillPath: s.path };
      }
    } else throw new SkillError(400, 'from.kind must be "project" or "user"');

    const cleanup = () => fs.rmSync(path.dirname(staged.dir), { recursive: true, force: true });
    try {
      if (!FOLDER_RE.test(name)) throw new SkillError(400, 'bad skill name');
      const job = { target, targetRoot, dirs, name, id, staged, provenance, reviewedBy, origin, by };
      const prev = this.busy.get(targetRoot) ?? Promise.resolve();
      const next = prev.catch(() => {}).then(() => (body.mode === 'pr' ? this.toPr(job) : this.toLocal(job)));
      this.busy.set(targetRoot, next.catch(() => {}));
      return await next;
    } finally {
      cleanup();
    }
  }

  private async requireRepo(root: string, name: string): Promise<void> {
    try {
      await run(root, ['rev-parse', '--git-dir']);
    } catch {
      throw new SkillError(400, `${name} is not a git repository`);
    }
  }

  private async toLocal(j: Job): Promise<SkillCopyResult> {
    await this.requireRepo(j.targetRoot, j.target.name);
    const written: string[] = [];
    const dests = j.dirs.map((d) => ({ dir: d, dest: path.join(j.targetRoot, d, j.name) }));
    for (const { dir, dest } of dests) {
      const parent = realOrNull(path.join(j.targetRoot, dir));
      if (parent && !inside(parent, j.targetRoot)) throw new SkillError(400, `${dir} points outside the repo`);
      this.refuseExisting(dest, `${dir}/${j.name}`);
      if ((await run(j.targetRoot, ['ls-files', '--', `${dir}/${j.name}`])).trim()) throw new SkillError(409, `${dir}/${j.name} is tracked in ${j.target.name} (deleted in the working tree?); resolve it first`);
    }
    try {
      for (const { dir, dest } of dests) {
        fs.mkdirSync(path.dirname(dest), { recursive: true });
        const tmp = `${dest}.shephrd-tmp-${process.pid}`;
        fs.rmSync(tmp, { recursive: true, force: true });
        fs.cpSync(j.staged.dir, tmp, { recursive: true });
        fs.renameSync(tmp, dest);
        written.push(dest);
      }
      const exclude = path.resolve(j.targetRoot, (await run(j.targetRoot, ['rev-parse', '--git-path', 'info/exclude'])).trim());
      const have = fs.existsSync(exclude) ? fs.readFileSync(exclude, 'utf8') : '';
      const lines = j.dirs.map((d) => `${d}/${j.name}`).filter((l) => !have.split('\n').includes(l));
      if (lines.length) {
        fs.mkdirSync(path.dirname(exclude), { recursive: true });
        fs.appendFileSync(exclude, `${have && !have.endsWith('\n') ? '\n' : ''}${lines.join('\n')}\n`);
      }
    } catch (err) {
      for (const w of written) fs.rmSync(w, { recursive: true, force: true });
      for (const { dest } of dests) fs.rmSync(`${dest}.shephrd-tmp-${process.pid}`, { recursive: true, force: true });
      if (err instanceof SkillError) throw err;
      return { state: 'failed', files: [], error: why(err) };
    }
    this.audit(j.by, j.id, j.staged.hash, `copy-local:${j.target.id}`);
    return { state: 'written-local', files: this.filesOf(j) };
  }

  private refuseExisting(dest: string, rel: string): void {
    let st: fs.Stats;
    try {
      st = fs.lstatSync(dest);
    } catch {
      return;
    }
    let hash = 'not a skill folder';
    if (st.isDirectory()) {
      try {
        hash = computedHash(dest);
      } catch {
        /* unreadable: say so below */
      }
    }
    throw new SkillError(409, `${rel} already exists in the target (hash ${hash})`);
  }

  private filesOf(j: Job): string[] {
    return j.dirs.flatMap((d) => j.staged.files.map((f) => `${d}/${j.name}/${f}`));
  }

  private async toPr(j: Job): Promise<SkillCopyResult> {
    await this.requireRepo(j.targetRoot, j.target.name);
    const repo = await this.repoOf(j.targetRoot);
    if (!repo) throw new SkillError(400, `${j.target.name} has no GitHub origin to open a pull request on; copy it as Local only`);
    const base = await originDefault(j.targetRoot);
    if (!/^[A-Za-z0-9._/-]{1,200}$/.test(base)) throw new SkillError(400, 'the default branch has an unusual name');
    try {
      await run(j.targetRoot, ['fetch', '--quiet', 'origin', `+refs/heads/${base}:refs/remotes/origin/${base}`], 120_000);
    } catch (err) {
      return { state: 'failed', files: [], error: `could not fetch origin/${base}: ${why(err)}` };
    }

    const branch = await this.freeBranch(j.targetRoot, `chore/skill-${j.name}`, j.staged.hash);
    const wt = fs.mkdtempSync(path.join(os.tmpdir(), 'shephrd-skillcopy-wt-'));
    let created = false;
    let pushed = false;
    try {
      await run(j.targetRoot, ['worktree', 'add', '-q', '-b', branch, wt, `origin/${base}`], 120_000);
      created = true;
      const wtReal = fs.realpathSync(wt);
      for (const dir of j.dirs) {
        const parent = realOrNull(path.join(wt, dir));
        if (parent && !inside(parent, wtReal)) throw new SkillError(400, `${dir} points outside the repo`);
        this.refuseExisting(path.join(wt, dir, j.name), `${dir}/${j.name}`);
      }
      for (const dir of j.dirs) {
        const dest = path.join(wt, dir, j.name);
        fs.mkdirSync(path.dirname(dest), { recursive: true });
        if (!inside(fs.realpathSync(path.dirname(dest)), wtReal)) throw new SkillError(400, `${dir} points outside the repo`);
        fs.cpSync(j.staged.dir, dest, { recursive: true });
        if (computedHash(dest) !== j.staged.hash) throw new Error('the copy does not match its source');
      }
      const add = j.dirs.map((d) => `${d}/${j.name}`);
      if (j.provenance?.source && j.provenance.commit && j.provenance.skillPath) {
        try {
          fs.writeFileSync(
            path.join(wt, LOCK_FILE),
            lockWith(wt, j.name, { source: j.provenance.source, sourceType: 'github', commit: j.provenance.commit, skillPath: j.provenance.skillPath, computedHash: j.staged.hash }),
          );
          add.push(LOCK_FILE);
        } catch (err) {
          // A lock file we cannot read is left alone; the PR carries the skill without a provenance entry.
          if (!(err instanceof LockError)) throw err;
        }
      }
      await run(wt, ['add', '--', ...add]);
      const ident = (await run(wt, ['config', 'user.email']).catch(() => '')).trim() ? [] : ['-c', 'user.name=Shephrd', '-c', 'user.email=shephrd@users.noreply.github.com'];
      await run(wt, [...ident, 'commit', '-q', '-m', `chore: add the ${j.name} skill`], 60_000);
      await run(wt, ['push', '-q', '-u', 'origin', branch], 120_000);
      pushed = true;
      const gh = await this.gh(
        ['pr', 'create', '--repo', repo, '--head', branch, '--base', base, '--title', `chore: add the ${j.name} skill`, '--body', this.prBody(j)],
        60_000,
      );
      if (gh.code !== 0) return { state: 'failed', branch, files: this.filesOf(j), error: `the branch ${branch} was pushed but gh pr create failed: ${why({ stderr: gh.stderr })}` };
      const prUrl = gh.stdout.trim().split('\n').reverse().find((l) => /^https:\/\/\S+\/pull\/\d+/.test(l.trim()))?.trim();
      this.audit(j.by, j.id, j.staged.hash, `copy-pr:${j.target.id}`);
      return { state: 'pr-opened', branch, ...(prUrl ? { prUrl } : {}), files: this.filesOf(j) };
    } catch (err) {
      if (err instanceof SkillError) throw err;
      return { state: 'failed', ...(pushed ? { branch } : {}), files: [], error: why(err) };
    } finally {
      if (created) await run(j.targetRoot, ['worktree', 'remove', '--force', wt]).catch(() => {});
      fs.rmSync(wt, { recursive: true, force: true });
      await run(j.targetRoot, ['worktree', 'prune']).catch(() => {});
      // The branch lives on in origin once pushed; no local branch is left behind either way.
      await run(j.targetRoot, ['branch', '-D', branch]).catch(() => {});
    }
  }

  /** `want`, or `want-<hash8>` (then a counter) when a local or remote branch already has that name. */
  private async freeBranch(root: string, want: string, hash: string): Promise<string> {
    const taken = async (b: string) => {
      if ((await run(root, ['branch', '--list', '--', b]).catch(() => '')).trim()) return true;
      return !!(await run(root, ['ls-remote', '--heads', 'origin', b], 60_000).catch(() => '')).trim();
    };
    for (const b of [want, `${want}-${hash.slice(0, 8)}`]) if (!(await taken(b))) return b;
    for (let i = 2; i < 20; i++) if (!(await taken(`${want}-${hash.slice(0, 8)}-${i}`))) return `${want}-${hash.slice(0, 8)}-${i}`;
    throw new SkillError(409, `too many branches named ${want}`);
  }

  private prBody(j: Job): string {
    const p = j.provenance;
    return [
      `Adds the \`${j.name}\` skill to ${j.dirs.map((d) => `\`${d}\``).join(' and ')}.`,
      '',
      `- **From:** ${j.origin}`,
      p?.source ? `- **Upstream:** \`${p.source}\` at \`${p.commit}\` (\`${p.skillPath}\`)` : '- **Upstream:** none recorded (copied from a local folder)',
      `- **Hash:** \`${j.staged.hash}\` (SHA-256 over its files, skills CLI algorithm)`,
      `- **Files:** ${j.staged.files.length}`,
      j.reviewedBy ? `- Reviewed by ${j.reviewedBy} in Shephrd.` : `- Copied by ${j.by} in Shephrd from a checkout; it was not reviewed in the Shephrd registry, so review the diff.`,
      '',
      'Skills are code that agents run with their permissions: read the files before merging.',
      '',
      'Opened by Shephrd on an explicit Copy action.',
    ].join('\n');
  }
}

interface Job {
  target: Workspace;
  targetRoot: string;
  dirs: (typeof COPY_DIRS)[number][];
  name: string;
  id: string;
  staged: ReturnType<typeof stageFolder>;
  provenance: Partial<LockEntry> | undefined;
  reviewedBy: string | undefined;
  origin: string;
  by: string;
}
