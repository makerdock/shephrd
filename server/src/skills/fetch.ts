import { execFile } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { promisify } from 'node:util';
import { computedHash, listFiles } from './hash.ts';
import { frontmatter } from './flags.ts';
import { type SkillLimits, overLimit, skillLimits } from './limits.ts';

const run = promisify(execFile);

/**
 * Fetch one skill pinned to one commit. github.com over https only (`base` is injected by tests), the ref resolved to a
 * full SHA first and only that commit fetched. Nothing from the repo is executed: git reads the tree, the limits are
 * checked on the tree listing before any content is written, and the extracted folder is checked again.
 */

// The same shapes as cloud/prework.ts (REPO_RE, SHA_RE, SKILL_PATH_RE, SKILL_NAME_RE); kept here so prework.ts stays T5's.
export const REPO_RE = /^[A-Za-z0-9_.-]{1,100}\/[A-Za-z0-9_.-]{1,100}$/;
export const SHA_RE = /^[0-9a-f]{40}$/;
export const SKILL_PATH_RE = /^[A-Za-z0-9._-]+(\/[A-Za-z0-9._-]+)*$/;
export const SKILL_NAME_RE = /^[a-z0-9][a-z0-9-]{0,63}$/;
const REF_RE = /^[A-Za-z0-9._/-]{1,200}$/;
const SKILL_ID_RE = /^[A-Za-z0-9._-]{1,100}$/;

const TIMEOUT_MS = 120_000;

export class FetchError extends Error {}

export interface FetchedSkill {
  /** A temp folder holding the skill's files (no `.git`). The caller moves or removes it. */
  dir: string;
  name: string;
  description: string;
  hash: string;
  ref: string;
  treeSha: string;
  /** The skill's folder in the repo. */
  path: string;
}

export interface FetchOptions {
  /** `https://github.com`; a `file://` folder of bare repos (`<base>/<owner>/<repo>.git`) in tests. */
  base?: string;
  /** Size limits; the operator's (`skillLimits()`, env) when not given. */
  limits?: SkillLimits;
}

export interface FetchRequest {
  repo: string;
  skillId?: string;
  path?: string;
  ref?: string;
}

const badSegment = (p: string) => p.split('/').some((x) => /^\.+$/.test(x));

export function validateRepo(repo: string): void {
  if (!REPO_RE.test(repo) || badSegment(repo)) throw new FetchError(`bad repo ${JSON.stringify(repo)}`);
}

export function validatePath(p: string): void {
  if (!SKILL_PATH_RE.test(p) || badSegment(p)) throw new FetchError(`bad skill path ${JSON.stringify(p)}`);
}

async function git(args: string[], opts: { cwd?: string; base: string; maxBuffer?: number }): Promise<string> {
  const file = opts.base.startsWith('file:');
  try {
    const { stdout } = await run('git', ['-c', 'protocol.allow=never', '-c', `protocol.${file ? 'file' : 'https'}.allow=always`, '-c', 'core.hooksPath=/dev/null', ...args], {
      cwd: opts.cwd,
      timeout: TIMEOUT_MS,
      maxBuffer: opts.maxBuffer ?? 8 * 1024 * 1024,
      encoding: 'utf8',
      env: { PATH: process.env.PATH ?? '', HOME: os.tmpdir(), GIT_TERMINAL_PROMPT: '0', GIT_CONFIG_NOSYSTEM: '1', GIT_CONFIG_GLOBAL: '/dev/null' },
    });
    return stdout;
  } catch (err) {
    const e = err as { stderr?: string; message: string };
    throw new FetchError(`git ${args[0]} failed: ${(e.stderr || e.message).split('\n')[0]!.slice(0, 200)}`);
  }
}

const remoteUrl = (base: string, repo: string) => `${base}/${repo}.git`;

/** `ref` (a branch, a tag, a SHA; default the default branch) as the 40-hex commit it names right now. */
export async function resolveRef(repo: string, ref: string | undefined, opts: FetchOptions = {}): Promise<string> {
  validateRepo(repo);
  if (ref && SHA_RE.test(ref)) return ref;
  if (ref && (!REF_RE.test(ref) || ref.startsWith('-') || ref.includes('..'))) throw new FetchError(`bad ref ${JSON.stringify(ref)}`);
  const base = opts.base ?? 'https://github.com';
  const patterns = ref ? [`refs/heads/${ref}`, `refs/tags/${ref}^{}`, `refs/tags/${ref}`] : ['HEAD'];
  const out = await git(['ls-remote', remoteUrl(base, repo), ...patterns], { base });
  const lines = out.split('\n').filter(Boolean).map((l) => l.split('\t'));
  // Prefer the peeled tag (the commit under an annotated tag), then a branch, then a lightweight tag.
  const pick = (name: string) => lines.find((l) => l[1] === name)?.[0];
  const sha = ref ? (pick(`refs/tags/${ref}^{}`) ?? pick(`refs/heads/${ref}`) ?? pick(`refs/tags/${ref}`)) : pick('HEAD');
  if (!sha || !SHA_RE.test(sha)) throw new FetchError(`no such ref ${ref ?? 'HEAD'} in ${repo}`);
  return sha;
}

interface TreeEntry {
  mode: string;
  type: string;
  size: number;
  path: string;
}

function parseTree(out: string): TreeEntry[] {
  return out
    .split('\0')
    .filter(Boolean)
    .map((rec) => {
      const m = /^(\d+) (\w+) [0-9a-f]+ +(-|\d+)\t(.*)$/s.exec(rec);
      if (!m) throw new FetchError('unreadable tree listing');
      return { mode: m[1]!, type: m[2]!, size: m[3] === '-' ? 0 : Number(m[3]), path: m[4]! };
    });
}

/** Where `skillId` lives in the tree: `<id>/SKILL.md` or `<dir>/<id>/SKILL.md`, the shallowest. */
async function locate(tmp: string, sha: string, skillId: string, base: string): Promise<string> {
  const out = await git(['ls-tree', '-r', '-z', '--name-only', sha], { cwd: tmp, base, maxBuffer: 64 * 1024 * 1024 });
  const hits = out
    .split('\0')
    .filter((p) => p === `${skillId}/SKILL.md` || p.endsWith(`/${skillId}/SKILL.md`))
    .map((p) => p.slice(0, -'/SKILL.md'.length))
    .sort((a, b) => a.split('/').length - b.split('/').length || a.localeCompare(b));
  if (!hits[0]) throw new FetchError(`no skill ${skillId} (a folder with SKILL.md) in that repo`);
  return hits[0];
}

/** Every entry of the extracted folder is a plain file or folder, within the limits. */
function checkExtracted(dir: string, limits: SkillLimits): void {
  let files = 0;
  let bytes = 0;
  let largest = { path: '', size: 0 };
  const walk = (d: string) => {
    for (const e of fs.readdirSync(d, { withFileTypes: true })) {
      const abs = path.join(d, e.name);
      const st = fs.lstatSync(abs);
      if (st.isSymbolicLink()) throw new FetchError(`a symlink (${path.relative(dir, abs)}) is not allowed in a skill`);
      if (st.isDirectory()) walk(abs);
      else if (st.isFile()) {
        files++;
        bytes += st.size;
        if (st.size > largest.size) largest = { path: path.relative(dir, abs), size: st.size };
      } else throw new FetchError(`${path.relative(dir, abs)} is not a regular file`);
    }
  };
  walk(dir);
  const over = overLimit(limits, files, bytes, largest);
  if (over) throw new FetchError(over);
}

export async function fetchSkill(req: FetchRequest, opts: FetchOptions = {}): Promise<FetchedSkill> {
  validateRepo(req.repo);
  if (req.path !== undefined) validatePath(req.path);
  if (req.skillId !== undefined && !SKILL_ID_RE.test(req.skillId)) throw new FetchError(`bad skill id ${JSON.stringify(req.skillId)}`);
  if (req.path === undefined && req.skillId === undefined) throw new FetchError('give a skillId or a path');
  const base = opts.base ?? 'https://github.com';
  const limits = opts.limits ?? skillLimits();
  const sha = await resolveRef(req.repo, req.ref, opts);
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'shephrd-skill-'));
  try {
    await git(['init', '--quiet'], { cwd: tmp, base });
    await git(['fetch', '--quiet', '--depth', '1', '--no-tags', remoteUrl(base, req.repo), sha], { cwd: tmp, base });
    const head = (await git(['rev-parse', 'FETCH_HEAD'], { cwd: tmp, base })).trim();
    if (head !== sha) throw new FetchError('the remote returned a different commit than the one pinned');
    const skillPath = req.path ?? (await locate(tmp, sha, req.skillId!, base));
    validatePath(skillPath);
    const tree = parseTree(await git(['ls-tree', '-r', '-z', '-l', sha, '--', skillPath], { cwd: tmp, base, maxBuffer: 16 * 1024 * 1024 }));
    if (!tree.some((t) => t.path === `${skillPath}/SKILL.md`)) throw new FetchError(`${skillPath} has no SKILL.md`);
    // Limits and modes come from the tree listing, before any content is written.
    const biggest = tree.reduce((a, t) => (t.size > a.size ? { path: t.path.slice(skillPath.length + 1), size: t.size } : a), { path: '', size: 0 });
    const over = overLimit(limits, tree.length, tree.reduce((n, t) => n + t.size, 0), biggest);
    if (over) throw new FetchError(over);
    for (const t of tree) {
      if (t.mode === '120000') throw new FetchError(`a symlink (${t.path}) is not allowed in a skill`);
      if (t.type !== 'blob' || (t.mode !== '100644' && t.mode !== '100755')) throw new FetchError(`${t.path} is not a regular file`);
      if (t.path.split('/').some((s) => s === '..')) throw new FetchError('bad path in the tree');
    }
    const tarFile = path.join(tmp, 'skill.tar');
    await git(['archive', '--format=tar', '-o', tarFile, sha, '--', skillPath], { cwd: tmp, base });
    const out = path.join(tmp, 'out');
    fs.mkdirSync(out);
    await run('tar', ['-xf', tarFile, '-C', out, '--strip-components', String(skillPath.split('/').length), '--no-same-owner', '--no-same-permissions'], { timeout: TIMEOUT_MS });
    // `--no-same-permissions` applies the umask; keep the executable bit the tree recorded so the flags see it.
    for (const t of tree) if (t.mode === '100755') fs.chmodSync(path.join(out, t.path.slice(skillPath.length + 1)), 0o755);
    fs.rmSync(path.join(out, '.git'), { recursive: true, force: true });
    checkExtracted(out, limits);
    const treeSha = (await git(['rev-parse', `${sha}:${skillPath}`], { cwd: tmp, base })).trim();
    const fm = frontmatter(fs.readFileSync(path.join(out, 'SKILL.md'), 'utf8'));
    const name = fm.name || path.posix.basename(skillPath);
    if (!SKILL_NAME_RE.test(name)) throw new FetchError(`the skill's name ${JSON.stringify(name.slice(0, 80))} must be lowercase letters, digits and dashes`);
    if (listFiles(out).length === 0) throw new FetchError('the skill has no files');
    const final = fs.mkdtempSync(path.join(os.tmpdir(), 'shephrd-skill-ok-'));
    fs.rmSync(final, { recursive: true });
    fs.renameSync(out, final);
    return { dir: final, name, description: (fm.description ?? '').slice(0, 500), hash: computedHash(final), ref: sha, treeSha, path: skillPath };
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
}
