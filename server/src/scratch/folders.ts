import { createHash, randomUUID } from 'node:crypto';
import fs from 'node:fs';
import fsp from 'node:fs/promises';
import path from 'node:path';

/**
 * Where Claude Code keeps a session's scratch, and the only code that deletes it. Read from Claude Code 2.1.336's own
 * source and checked against real folders (2.1.346): the temp root is `<base>/claude-<uid>` (0700), `base` being
 * `CLAUDE_CODE_TMPDIR`, else the OS temp dir (so `TMPDIR` moves it too). In it:
 *
 * - `<cwd, every non-alphanumeric as '-'>/<session id>/{scratchpad,tasks,images,…}` (over 200 characters the name is cut
 *   and gets a hash, so folders are found by session id under every name, never by working the name out);
 * - `s/<12 digits>/scratchpad` in newer versions: the digits are a hash of the session id (`shortName`), so whose it is
 *   can be told without a transcript.
 *
 * Everything else in the root (`bundled-skills`, `bash-edit-diff`, `fswatch-probe-*`) is shared or Claude Code's own to
 * clean, and is never touched. Nothing here follows a symlink: a root, parent or folder that is one is skipped, and the
 * delete unlinks the ones inside.
 */

export const SESSION_ID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
const SLUG = /^-[A-Za-z0-9-]*$/;
const SHORT = /^\d{12}$/;
/** A folder already renamed away by `removeFolder`, whose delete was cut off: ours, finished by the next sweep. */
const GONE = /^shephrd-gone-[0-9a-f]{12}$/;

/** Claude Code's folder name for a working directory. Over 200 characters it adds a hash: compare with `sameSlug`. */
export const slugOf = (cwd: string) => cwd.replace(/[^a-zA-Z0-9]/g, '-');
export const sameSlug = (slug: string, cwd: string) => {
  const s = slugOf(cwd);
  return s.length <= 200 ? slug === s : slug.startsWith(`${s.slice(0, 200)}-`);
};

/** `s/<this>`: the first 8 bytes of the id's SHA-256, modulo 10^12, as 12 digits. */
export function shortName(sessionId: string): string {
  const digest = createHash('sha256').update(sessionId.toLowerCase()).digest();
  return String(digest.readBigUInt64BE() % 10n ** 12n).padStart(12, '0');
}

export interface ScratchFolder {
  /** Claude Code's temp root (a real path) it is in. */
  root: string;
  path: string;
  /** The cwd part of its path; null for `s/<digits>`. */
  slug: string | null;
  /** Null for a short folder no known id hashes to. */
  sessionId: string | null;
  short: string;
}

/** A real directory of this user's, not a symlink. */
function ownDir(p: string, uid: number): fs.Stats | null {
  try {
    const st = fs.lstatSync(p);
    return st.isDirectory() && st.uid === uid ? st : null;
  } catch {
    return null;
  }
}

const names = (dir: string): string[] => {
  try {
    return fs.readdirSync(dir);
  } catch {
    return [];
  }
};

/** `<base>/claude-<uid>` for each base that has one, as real paths, each once. */
export function claudeRoots(bases: (string | undefined)[], uid: number): string[] {
  const out = new Set<string>();
  for (const b of bases) {
    if (!b || !path.isAbsolute(b)) continue;
    try {
      const root = path.join(fs.realpathSync(b), `claude-${uid}`);
      if (ownDir(root, uid)) out.add(root);
    } catch {
      // No such base.
    }
  }
  return [...out];
}

/** Every folder of these sessions, in both layouts. */
export function foldersOf(roots: string[], sessionIds: string[], uid: number): ScratchFolder[] {
  const ids = [...new Set(sessionIds)].filter((id) => SESSION_ID.test(id));
  if (!ids.length) return [];
  return roots.flatMap((root) => {
    const slugs = names(root).filter((n) => SLUG.test(n) && ownDir(path.join(root, n), uid));
    const s = ownDir(path.join(root, 's'), uid);
    return ids.flatMap((sessionId) => {
      const short = shortName(sessionId);
      const long = slugs.map((slug) => ({ root, path: path.join(root, slug, sessionId), slug, sessionId, short }));
      const all: ScratchFolder[] = s ? [...long, { root, path: path.join(root, 's', short), slug: null, sessionId, short }] : long;
      return all.filter((f) => ownDir(f.path, uid));
    });
  });
}

/** Every folder that matches a layout exactly, whoever's. `idOf`: a known session id by its short name. */
export function allFolders(roots: string[], uid: number, idOf: (short: string) => string | null): ScratchFolder[] {
  return roots.flatMap((root) => {
    const long = names(root)
      .filter((n) => SLUG.test(n) && ownDir(path.join(root, n), uid))
      .flatMap((slug) => names(path.join(root, slug)).filter((id) => SESSION_ID.test(id)).map((id) => ({ root, path: path.join(root, slug, id), slug, sessionId: id, short: shortName(id) })));
    const s = path.join(root, 's');
    const short = ownDir(s, uid)
      ? names(s)
          .filter((n) => SHORT.test(n) && names(path.join(s, n)).every((c) => c === 'scratchpad'))
          .map((n) => ({ root, path: path.join(s, n), slug: null, sessionId: idOf(n), short: n }))
      : [];
    return [...long, ...short].filter((f) => ownDir(f.path, uid));
  });
}

/** What removals that were cut off left in the roots. */
export const unfinished = (roots: string[], uid: number) => roots.flatMap((r) => names(r).filter((n) => GONE.test(n)).map((n) => path.join(r, n)).filter((p) => ownDir(p, uid)));

/**
 * Staging folders Shephrd's own code makes with `mkdtemp` and removes itself, so one that is left was cut off by a crash.
 * Exact prefixes only (setup/install.ts, ideas/preview.ts, media/github-media.ts, skills/*, uploads/uploads.ts).
 */
const STAGING = /^shephrd-(?:gh|claude|preview|gh-svg|skill|skill-ok|upload|skillcopy-src|skillcopy-wt)-[A-Za-z0-9]{6}$/;
export function stagingFolders(tmp: string, uid: number): string[] {
  try {
    const dir = fs.realpathSync(tmp);
    return names(dir).filter((n) => STAGING.test(n)).map((n) => path.join(dir, n)).filter((p) => ownDir(p, uid));
  } catch {
    return [];
  }
}

export interface TreeFacts {
  bytes: number;
  /** The newest change in it (ms). */
  touched: number;
  /** Something is mounted inside: never deleted. */
  mounted: boolean;
}

/**
 * Whether something is mounted in `dir`, from `/proc/self/mountinfo` (Linux). A bind mount of a folder on the same disk
 * has the same device number, so `measure` can't see it.
 */
export function mountedIn(dir: string, mountinfo: string): boolean {
  return mountinfo.split('\n').some((line) => {
    const at = line.split(' ')[4]?.replace(/\\([0-7]{3})/g, (_, o: string) => String.fromCharCode(parseInt(o, 8)));
    return !!at && (at === dir || at.startsWith(`${dir}/`));
  });
}

/** Size and last change of a tree, following no symlink. Files that vanish meanwhile are skipped. */
export async function measure(dir: string): Promise<TreeFacts> {
  const top = await fsp.lstat(dir);
  const out: TreeFacts = { bytes: 0, touched: 0, mounted: false };
  const add = (st: fs.Stats) => {
    out.bytes += (st.blocks ?? 0) * 512;
    out.touched = Math.max(out.touched, st.mtimeMs, st.ctimeMs);
    if (st.dev !== top.dev) out.mounted = true;
  };
  add(top);
  const walk = async (d: string): Promise<void> => {
    const entries = await fsp.readdir(d, { withFileTypes: true }).catch((err: NodeJS.ErrnoException) => {
      if (err.code === 'ENOENT') return [];
      throw err;
    });
    for (const e of entries) {
      const p = path.join(d, e.name);
      const st = await fsp.lstat(p).catch(() => null);
      if (!st) continue;
      add(st);
      if (st.isDirectory()) await walk(p);
    }
  };
  await walk(dir);
  if (process.platform === 'linux' && mountedIn(await fsp.realpath(dir), await fsp.readFile('/proc/self/mountinfo', 'utf8'))) out.mounted = true;
  return out;
}

/** Make every folder in a tree writable again, following no symlink: Go's module cache is read-only, and stops a delete. */
async function unlock(dir: string): Promise<void> {
  // A folder we can't chmod (another owner's, e.g. root's and empty) may still be deletable: skip it, and let the delete
  // that follows say what it can't remove.
  await fsp.chmod(dir, 0o700).catch((err: NodeJS.ErrnoException) => {
    if (err.code !== 'EPERM') throw err;
  });
  const entries = await fsp.readdir(dir, { withFileTypes: true }).catch((err: NodeJS.ErrnoException) => {
    if (err.code !== 'EPERM' && err.code !== 'EACCES') throw err;
    return [];
  });
  for (const e of entries) if (e.isDirectory()) await unlock(path.join(dir, e.name));
}

/**
 * Delete one folder under `root`. Looked at again first (real directories all the way down, of this user, its real path
 * still inside `root`), then renamed within the root in one step, so a session that starts again at that moment makes a
 * new folder instead of losing files from a half-deleted one. False when it was already gone or isn't what it was.
 */
export async function removeFolder(root: string, folder: string, uid: number): Promise<boolean> {
  const rel = path.relative(root, folder);
  if (!rel || rel.startsWith('..') || path.isAbsolute(rel)) return false;
  if (!ownDir(root, uid)) return false;
  let at = root;
  for (const part of rel.split(path.sep)) {
    at = path.join(at, part);
    if (!ownDir(at, uid)) return false;
  }
  try {
    if (fs.realpathSync(folder) !== path.join(fs.realpathSync(root), rel)) return false;
    const gone = GONE.test(rel) ? folder : path.join(root, `shephrd-gone-${randomUUID().replace(/-/g, '').slice(0, 12)}`);
    if (gone !== folder) fs.renameSync(folder, gone);
    // Unlocked first, never after a failed delete: `fsp.rm` removes a folder's entries in parallel, so one that fails on a
    // read-only folder rejects while its siblings are still being deleted, and a second delete started then races them
    // and can leave the folder behind.
    await unlock(gone);
    await fsp.rm(gone, { recursive: true, force: true, maxRetries: 2 });
    return true;
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === 'ENOENT') return false;
    throw err;
  }
}
