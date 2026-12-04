import { createHash } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import type { MigrationBlocker, MigrationExclusion, MigrationGit } from '@shephrd/shared';
import { redact, secretCounts, TYPED_RULES } from '../redact.ts';
import { branchesOf, git, must, MoveProblem, readBlobs, resolve, stashesOf, worktreesOf, type WorktreeEntry } from './git.ts';
import { LIMITS, placePath, safeBranch } from './manifest.ts';
import type { Places } from './records.ts';

/**
 * The source's git state as one bundle, without writing to the checkout: snapshots are built from a copy of each index,
 * and every new object and ref goes to a scratch repository that borrows the source's objects.
 */

/** Regenerable folders: untracked files in them stay behind even where nothing ignores them. Only names nobody keeps work in. */
export const REGENERABLE = ['node_modules', '.next', '.nuxt', '.turbo', '.parcel-cache', '.gradle', 'DerivedData', '__pycache__', '.venv', '.pytest_cache', '.mypy_cache', '.ruff_cache', '.DS_Store'];

export interface Capture {
  git: MigrationGit;
  blockers: MigrationBlocker[];
  exclusions: MigrationExclusion[];
  bundleBytes: number;
  /** Bytes of the files on disk, of the object store, and of the checkouts the destination will make. */
  usage: number;
  objects: number;
  checkouts: number;
}

const real = (p: string) => {
  try {
    return fs.realpathSync(p);
  } catch {
    return path.resolve(p);
  }
};
/** git prints real paths (`/private/tmp/…`), so the places are compared as real paths too. */
export const realPlaces = (p: Places): Places => ({ root: p.root && real(p.root), worktrees: p.worktrees && real(p.worktrees), home: real(p.home) });

export async function sha256File(file: string): Promise<string> {
  const hash = createHash('sha256');
  for await (const chunk of fs.createReadStream(file)) hash.update(chunk as Buffer);
  return hash.digest('hex');
}

/** A bare repository in `dir` that reads the source's objects and receives every new one. */
export async function scratchRepo(root: string, dir: string): Promise<string> {
  const objects = (await must(root, ['rev-parse', '--path-format=absolute', '--git-path', 'objects'], 'reading the repository')).trim();
  fs.rmSync(dir, { recursive: true, force: true });
  fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
  const format = (await git(root, ['rev-parse', '--show-object-format'])).out.trim() || 'sha1';
  await must(dir, ['init', '-q', '--bare', '--template=', `--object-format=${format}`, '.'], 'preparing the export');
  fs.mkdirSync(path.join(dir, 'objects', 'info'), { recursive: true });
  fs.writeFileSync(path.join(dir, 'objects', 'info', 'alternates'), `${objects}\n`);
  return dir;
}

const escapeGlob = (s: string) => s.replace(/[\\*?[\] !#]/g, (c) => `\\${c}`);
/** Worktrees of the same repository that live inside this one's folder: their own snapshots, never part of this one's. */
const nestedIn = (wt: string, all: WorktreeEntry[]) => all.filter((w) => w.path !== wt && w.path.startsWith(`${wt}/`)).map((w) => w.path.slice(wt.length + 1));

function excludesFile(dir: string, nested: string[]): string {
  const file = path.join(dir, 'excludes');
  fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
  fs.writeFileSync(file, [...REGENERABLE, ...nested.map((n) => `/${escapeGlob(n)}/`)].join('\n') + '\n');
  return file;
}

export class Unreadable extends Error {
  paths: string[];
  constructor(paths: string[]) {
    super(`Can’t read ${paths.length ? paths.slice(0, 3).join(', ') : 'some files'}`);
    this.paths = paths;
  }
}

/**
 * The tree of everything in `wt` that isn't ignored, as `git add -A` would stage it. Uses a copy of the index; with
 * `scratch`, objects go there and nothing in the repository is written.
 */
export async function snapshotTree(wt: string, all: WorktreeEntry[], work: string, scratch: string | null): Promise<string> {
  fs.mkdirSync(work, { recursive: true, mode: 0o700 });
  const dir = fs.mkdtempSync(path.join(work, 'tree-'));
  try {
    const index = path.join(dir, 'index');
    const own = (await must(wt, ['rev-parse', '--path-format=absolute', '--git-path', 'index'], 'reading the checkout')).trim();
    // A copy keeps the stat cache: from an empty index git would read every file again.
    if (fs.existsSync(own)) {
      fs.copyFileSync(own, index);
      // With the original's times: git takes a file as unchanged when its size and mtime match the index entry, unless the
      // entry is as new as the index file ("racily clean"), when it reads the file. A copy stamped now would hide an
      // edit that kept the size, made in the same second as the last index write.
      const st = fs.statSync(own);
      fs.utimesSync(index, st.atime, st.mtime);
    }
    const env: Record<string, string> = { GIT_INDEX_FILE: index, ...(scratch ? { GIT_OBJECT_DIRECTORY: path.join(scratch, 'objects') } : {}) };
    // Files git was told to assume unchanged (or a sparse checkout skips, but that exist) can hold edits too.
    const flags = (await must(wt, ['ls-files', '-v', '-z'], 'reading the checkout', { env })).split('\0').filter(Boolean);
    const assumed = flags.filter((l) => /^[a-z] /.test(l)).map((l) => l.slice(2));
    const skipped = flags.filter((l) => /^[Ss] /.test(l) && fs.lstatSync(path.join(wt, l.slice(2)), { throwIfNoEntry: false })).map((l) => l.slice(2));
    if (assumed.length) await must(wt, ['update-index', '-z', '--no-assume-unchanged', '--stdin'], 'reading the checkout', { env, input: assumed.join('\0') });
    if (skipped.length) await must(wt, ['update-index', '-z', '--no-skip-worktree', '--stdin'], 'reading the checkout', { env, input: skipped.join('\0') });
    const add = await git(wt, ['-c', `core.excludesFile=${excludesFile(dir, nestedIn(wt, all))}`, '-c', 'advice.addEmbeddedRepo=false', '-c', 'core.safecrlf=false', 'add', '-A'], { env, timeout: 600_000 });
    const denied = [...add.err.matchAll(/(?:open\("([^"]+)"\)|could not open directory '([^']+)'|unable to index file '([^']+)'): ?(?:Permission denied|Operation not permitted|Input\/output error)?/g)].map((m) => (m[1] ?? m[2] ?? m[3])!);
    if (denied.length) throw new Unreadable([...new Set(denied)]);
    if (!add.ok) throw new MoveProblem(/No space left/i.test(add.err) ? 'disk' : 'internal', `Git couldn’t read the files in ${path.basename(wt)}: ${add.err.split('\n').pop()}`);
    return (await must(wt, ['write-tree'], 'reading the checkout', { env })).trim();
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
}

const IDENTITY = { GIT_AUTHOR_NAME: 'Shephrd', GIT_AUTHOR_EMAIL: 'move@shephrd.invalid', GIT_COMMITTER_NAME: 'Shephrd', GIT_COMMITTER_EMAIL: 'move@shephrd.invalid' };
/** One commit holding `tree` on top of `parent`. */
export async function commitTree(repo: string, tree: string, parent: string | null, message: string): Promise<string> {
  return (await must(repo, ['commit-tree', tree, ...(parent ? ['-p', parent] : []), '-m', message], 'saving the uncommitted work', { env: IDENTITY })).trim();
}

/** What a move must not change under: compared with the manifest before a move starts and before the source is archived. */
export interface SourceState {
  branches: Map<string, string>;
  stashes: string[];
  worktrees: { path: string; branch: string | null; head: string; tree: string | null }[];
}

export async function sourceState(root: string, work: string): Promise<SourceState> {
  const scratch = await scratchRepo(root, path.join(work, 'state.git'));
  try {
    const all = await worktreesOf(root);
    const worktrees: SourceState['worktrees'] = [];
    for (const w of all) {
      if (w.missing || w.bare || !w.head) continue;
      const tree = await snapshotTree(w.path, all, work, scratch);
      worktrees.push({ path: w.path, branch: w.branch, head: w.head, tree: tree === (await resolve(w.path, 'HEAD^{tree}')) ? null : tree });
    }
    return { branches: await branchesOf(root), stashes: (await stashesOf(root)).map((s) => s.commit), worktrees };
  } finally {
    fs.rmSync(scratch, { recursive: true, force: true });
  }
}

/** What differs from the manifest, in words; empty when nothing does. */
export function changedSince(g: MigrationGit, now: SourceState, places: Places): string[] {
  const out: string[] = [];
  for (const b of g.branches) if (now.branches.get(b.name) !== b.head) out.push(now.branches.has(b.name) ? `the branch ${b.name} has new commits` : `the branch ${b.name} is gone`);
  for (const name of now.branches.keys()) if (!g.branches.some((b) => b.name === name)) out.push(`the branch ${name} is new`);
  if (now.stashes.length !== g.stashes.length || now.stashes.some((c, n) => c !== g.stashes[n]!.commit)) out.push('the stash list changed');
  const at = realPlaces(places);
  const key = (w: { path: string | null; head: string; branch: string | null; tree: string | null }) => `${w.path ?? '?'}\0${w.branch ?? ''}\0${w.head}\0${w.tree ?? ''}`;
  const called = (p: string | null) => (p === '{{shephrd:root}}' ? 'the checkout' : p ? `the worktree ${path.basename(p)}` : 'a worktree');
  const was = new Map(g.worktrees.map((w) => [key(w), w]));
  for (const w of now.worktrees) {
    const p = placePath(real(w.path), at);
    if (!was.delete(key({ ...w, path: p }))) out.push(`${called(p)} changed`);
  }
  for (const w of was.values()) out.push(`${called(w.path)} changed`);
  return [...new Set(out)];
}

// ---- Blockers ------------------------------------------------------------------------------------------------------

const SAMPLE = /\.(?:example|sample|template|dist|defaults?|test)$/i;
const CREDENTIAL_NAME = /(?:^|\/)(?:\.env(?:\.[^/]*)?|\.netrc|\.npmrc|\.pypirc|\.git-credentials|\.htpasswd|id_(?:rsa|dsa|ecdsa|ed25519)|credentials(?:\.json)?|client_secret[^/]*\.json|service[-_]?account[^/]*\.json|[^/]+\.(?:pem|p12|pfx|jks|keystore|p8|key))$/i;
const credentialName = (p: string) => CREDENTIAL_NAME.test(p) && !SAMPLE.test(p);
const credentialText = (t: string) => Object.keys(secretCounts(t)).some((r) => TYPED_RULES.has(r));
const SCAN_BYTES = 2 * 1024 * 1024;

const split = (s: string) => s.split('\0').filter(Boolean);

async function operationPaths(wt: string): Promise<{ what: string; paths: string[] } | null> {
  const dir = (await must(wt, ['rev-parse', '--absolute-git-dir'], 'reading the checkout')).trim();
  const ops: [string, string][] = [['MERGE_HEAD', 'A merge'], ['rebase-merge', 'A rebase'], ['rebase-apply', 'A rebase'], ['CHERRY_PICK_HEAD', 'A cherry-pick'], ['REVERT_HEAD', 'A revert'], ['BISECT_LOG', 'A bisect'], ['sequencer', 'A cherry-pick or revert']];
  const unmerged = [...new Set(split(await must(wt, ['ls-files', '-u', '-z'], 'reading the checkout')).map((l) => l.slice(l.indexOf('\t') + 1)))];
  const op = ops.find(([f]) => fs.existsSync(path.join(dir, f)));
  return op || unmerged.length ? { what: op?.[1] ?? 'A conflict', paths: unmerged } : null;
}

/** Submodules with changes of their own. */
async function dirtySubmodules(wt: string): Promise<string[]> {
  const out = split(await must(wt, ['status', '--porcelain=v2', '-z', '--ignore-submodules=none', '--untracked-files=no'], 'reading the checkout', { timeout: 600_000 }));
  return out.filter((l) => /^[12] .. S(?:C..|.M.|..U) /.test(l)).map((l) => l.split(' ').slice(l[0] === '1' ? 8 : 9).join(' '));
}

class Blockers {
  list: MigrationBlocker[] = [];
  add(kind: MigrationBlocker['kind'], message: string, paths: string[] = []) {
    const b = this.list.find((x) => x.kind === kind && x.message === message);
    if (b) b.paths = [...new Set([...b.paths, ...paths])].slice(0, 20);
    else this.list.push({ kind, message, paths: [...new Set(paths)].slice(0, 20) });
  }
}

export interface CaptureOptions {
  places: Places;
  /** A folder of this export's own; the bundle is written to `<dir>/repo.bundle`. */
  dir: string;
  /** Free bytes where `dir` is, checked before a bundle is built. */
  free: () => Promise<number>;
}

export async function captureGit(root: string, opts: CaptureOptions): Promise<Capture> {
  const { dir } = opts;
  const places = realPlaces(opts.places);
  const blockers = new Blockers();
  const exclusions: MigrationExclusion[] = [];
  const all = await worktreesOf(root);
  const scratch = await scratchRepo(root, path.join(dir, 'scratch.git'));
  const g: MigrationGit = { branches: [], worktrees: [], stashes: [], bundleSha256: null };
  let usage = 0;
  let checkouts = 0;
  let bundleBytes = 0;
  try {
    if (!all[0]?.head || all[0].bare) {
      blockers.add('unreadable', 'This project has no checkout with commits yet, so there is nothing to clone from.');
      return { git: g, blockers: blockers.list, exclusions, bundleBytes, usage, objects: 0, checkouts };
    }
    const branches = await branchesOf(root);
    const odd = [...branches.keys()].filter((b) => !safeBranch(b));
    if (odd.length) blockers.add('unreadable', 'A branch has a name that can’t be moved. Rename it.', odd);

    for (const w of all) {
      if (w.missing || !w.head) {
        exclusions.push({ what: `Worktree ${path.basename(w.path)}`, count: 1, reason: 'its folder is gone; its branch still moves' });
        continue;
      }
      const where = placePath(real(w.path), places);
      const label = (p: string) => (w === all[0] ? p : `${path.basename(w.path)}/${p}`);
      const op = await operationPaths(w.path);
      if (op) blockers.add('git-operation', `${op.what} is in progress in ${path.basename(w.path)}. Finish or abort it.`, op.paths.map(label));
      const subs = await dirtySubmodules(w.path);
      if (subs.length) blockers.add('submodule', 'A submodule has changes of its own. Commit and push them there first.', subs.map(label));

      const ignores = ['-c', `core.excludesFile=${excludesFile(path.join(dir, 'tmp'), nestedIn(w.path, all))}`];
      const files = split(await must(w.path, [...ignores, 'ls-files', '-z', '--cached', '--others', '--exclude-standard'], 'listing the files'));
      const nested = files.filter((f) => f.endsWith('/'));
      if (nested.length) blockers.add('submodule', 'A git repository inside this one would be left behind. Move it out, or ignore it.', nested.map(label));
      let bytes = 0;
      const tooBig: string[] = [];
      for (const f of files) {
        const st = fs.lstatSync(path.join(w.path, f), { throwIfNoEntry: false });
        if (!st?.isFile()) continue;
        bytes += st.size;
        if (st.size > LIMITS.blobBytes) tooBig.push(label(f));
      }
      usage += bytes;
      if (tooBig.length) blockers.add('too-large', 'A file is too large to move.', tooBig);
      for (const x of await ignoredIn(w.path, ignores)) exclusions.push({ what: `${where ?? path.basename(w.path)}: ${x.what}`, count: x.count, reason: x.reason });

      let tree: string | null = null;
      let snapshot: string | null = null;
      if (!op && !nested.length && !tooBig.length) {
        try {
          const t = await snapshotTree(w.path, all, path.join(dir, 'tmp'), scratch);
          if (t !== (await resolve(w.path, 'HEAD^{tree}'))) tree = t;
        } catch (err) {
          if (!(err instanceof Unreadable)) throw err;
          blockers.add('unreadable', 'A file can’t be read. Fix its permissions, or ignore it.', err.paths.map(label));
        }
      }
      if (tree) {
        const added = split(await must(scratch, ['diff-tree', '-r', '-z', '--no-renames', '--name-only', '--diff-filter=A', w.head, tree], 'comparing the files'));
        const creds = added.filter((p) => credentialName(p) || credentialFile(path.join(w.path, p)));
        if (creds.length) blockers.add('credential-file', creds.length === 1 ? 'A new file looks like a credential. Ignore it or move it away.' : 'New files look like credentials. Ignore them or move them away.', creds.map(label));
        const edited = split(await must(scratch, ['diff-tree', '-r', '-z', '--no-renames', '--name-only', '--diff-filter=MT', w.head, tree], 'comparing the files'));
        const leaking = await newSecrets(scratch, edited.map((p) => ({ path: p, now: `${tree}:${p}`, before: [`${w.head}:${p}`] })));
        if (leaking.length) blockers.add('credential-file', leaking.length === 1 ? 'An edited file has a credential its committed version doesn’t. Take it out.' : 'Edited files have credentials their committed versions don’t. Take them out.', leaking.map(label));
        const links = (await must(scratch, ['diff-tree', '-r', '-z', '--no-renames', w.head, tree], 'comparing the files')).split('\0');
        const newLinks = links.flatMap((l, i) => (/^:(?!160000)\d{6} 160000 /.test(l) ? [links[i + 1]!] : []));
        if (newLinks.length) blockers.add('submodule', 'A git repository inside this one would be left behind. Move it out, or ignore it.', newLinks.map(label));
        const changed = split(await must(scratch, ['diff-tree', '-r', '-z', '--no-renames', '--name-only', '--diff-filter=d', w.head, tree], 'comparing the files'));
        const lfs = await lfsPaths(w.path, changed);
        if (lfs.length) blockers.add('lfs', 'Uncommitted Git LFS files can’t be carried. Commit and push them.', lfs.map(label));
        snapshot = await commitTree(scratch, tree, w.head, `Uncommitted work in ${w.branch ?? path.basename(w.path)}`);
        checkouts += bytes;
      } else if (w === all[0]) checkouts += bytes;
      g.worktrees.push({ path: where, branch: w.branch !== null && branches.has(w.branch) ? w.branch : null, head: w.head, snapshot, tree });
      if (!where) exclusions.push({ what: `Folder ${w.path.replace(`${places.home}/`, '~/')}`, count: 1, reason: 'it is in no place the new machine has; its branch and uncommitted work are kept there as branches' });
    }

    for (const s of await stashesOf(root)) {
      g.stashes.push({ ...s, message: redact(s.message).slice(0, 4000) });
      const creds = await stashCredentials(root, s.commit);
      if (creds.added.length) blockers.add('credential-file', `A new file in stash@{${s.position}} looks like a credential. Drop it from the stash.`, creds.added);
      if (creds.edited.length) blockers.add('credential-file', `An edited file in stash@{${s.position}} has a credential its committed version doesn’t. Drop it from the stash.`, creds.edited);
    }

    const remote = await remoteHeads(root, scratch);
    exclusions.push(...(await localRefs(root, remote.tags)));
    const not = remote.have.map((c) => `^${c}`).join('\n') + '\n';
    const unpushed = new Set(branches.size ? (await must(scratch, ['rev-list', '--stdin'], 'comparing with GitHub', { input: [...new Set(branches.values())].join('\n') + '\n' + not })).split('\n') : []);
    for (const [name, head] of branches) if (safeBranch(name)) g.branches.push({ name, head, pushed: !unpushed.has(head) });
    for (const b of g.worktrees) if (b.branch !== null && !safeBranch(b.branch)) b.branch = null;

    const refs = [
      ...g.branches.map((b, n) => [`heads/${n}`, b.head]),
      ...g.worktrees.flatMap((w, n) => [...(w.branch === null ? [[`detached/${n}`, w.head]] : []), ...(w.snapshot ? [[`snapshots/${n}`, w.snapshot]] : [])]),
      ...g.stashes.map((s) => [`stash/${s.position}`, s.commit]),
    ];
    if (refs.length) await must(scratch, ['update-ref', '--stdin'], 'preparing the bundle', { input: refs.map(([n, c]) => `create refs/shephrd-move/${n} ${c}\n`).join('') });
    const mine = ['--glob=refs/shephrd-move/*', '--stdin'];
    const any = (await must(scratch, ['rev-list', '--max-count=1', ...mine], 'comparing with GitHub', { input: not })).trim();
    if (any) {
      // What the commits bring (a stash's own parent commit may be on no branch); uncommitted work was checked above.
      const tips = [...new Set([...branches.values(), ...g.worktrees.map((w) => w.head), ...(await Promise.all(g.stashes.map((s) => resolve(root, `${s.commit}^1`)))).filter((c): c is string => !!c)])];
      const leaving = await commitSecrets(scratch, tips, not);
      if (leaving.length) blockers.add('credential-file', 'A commit GitHub doesn’t have holds what looks like a credential. Take it out of the commit, or push it yourself if it isn’t one.', leaving);
      const lfs = await lfsPointers(scratch, mine, not);
      if (lfs.length) blockers.add('lfs', 'Git LFS files in commits GitHub doesn’t have can’t be carried. Push them first.', lfs);
    }
    if (any && !blockers.list.length) {
      const size = Number(/^size: (\d+)/m.exec((await git(scratch, ['count-objects', '-v'])).out)?.[1] ?? 0) * 1024;
      const free = await opts.free();
      // The bundle holds at most what is new here and in the source's unpushed objects; their compressed size is unknown.
      if (free < size * 2 + 512 * 1024 * 1024) throw new MoveProblem('disk', 'There isn’t enough free space on this machine to prepare the project. Free some up and scan again.');
      const file = path.join(dir, 'repo.bundle');
      fs.rmSync(file, { force: true });
      await must(scratch, ['bundle', 'create', '--quiet', file, ...mine], 'building the bundle', { input: not, timeout: 30 * 60_000 });
      bundleBytes = fs.statSync(file).size;
      fs.chmodSync(file, 0o600);
      if (bundleBytes > LIMITS.blobBytes) blockers.add('too-large', 'The commits GitHub doesn’t have are too large to move. Push some branches first.');
      g.bundleSha256 = await sha256File(file);
    }
    const counts = (await git(root, ['count-objects', '-v'])).out;
    const objects = [...counts.matchAll(/^(?:size|size-pack): (\d+)/gm)].reduce((n, m) => n + Number(m[1]) * 1024, 0);
    return { git: g, blockers: blockers.list, exclusions, bundleBytes, usage: usage + objects, objects, checkouts };
  } finally {
    fs.rmSync(scratch, { recursive: true, force: true });
    fs.rmSync(path.join(dir, 'tmp'), { recursive: true, force: true });
  }
}

/** Ignored and regenerable paths, folders collapsed: the first 100 by name, the rest as one line. */
async function ignoredIn(wt: string, ignores: string[]): Promise<MigrationExclusion[]> {
  const paths = split(await must(wt, [...ignores, 'ls-files', '-z', '--others', '--ignored', '--exclude-standard', '--directory'], 'listing ignored files'));
  const reason = (p: string) => (REGENERABLE.includes(path.basename(p)) ? 'it can be made again' : 'git ignores it');
  const out = paths.slice(0, 100).map((p) => ({ what: redact(p).slice(0, 800), count: 1, reason: reason(p) }));
  if (paths.length > 100) out.push({ what: 'other ignored paths', count: paths.length - 100, reason: 'git ignores them' });
  return out;
}

function credentialFile(file: string): boolean {
  const st = fs.lstatSync(file, { throwIfNoEntry: false });
  if (!st?.isFile() || st.size > SCAN_BYTES) return false;
  return credentialBytes(fs.readFileSync(file));
}

const textOf = (b: Buffer | null | undefined): string | null => (b && b.length <= SCAN_BYTES && !b.subarray(0, 8192).includes(0) ? b.toString('utf8') : null);
const credentialBytes = (b: Buffer) => {
  const t = textOf(b);
  return t !== null && credentialText(t);
};
const keysIn = (t: string) => t.match(/-----BEGIN [A-Z0-9 ]*PRIVATE KEY-----[\s\S]*?(?:-----END|$)/g) ?? [];

/** A credential in `now` that none of `before` has: on a line, or as a key block, that isn't in them. */
function addsCredential(now: string, before: string[]): boolean {
  const lines = new Set(before.flatMap((t) => t.split('\n')));
  if (credentialText(now.split('\n').filter((l) => !lines.has(l)).join('\n'))) return true;
  const keys = new Set(before.flatMap(keysIn));
  return keysIn(now).some((k) => !keys.has(k));
}

/** The paths whose `now` (an object or `tree:path`) has a credential its `before` versions lack. */
async function newSecrets(repo: string, files: { path: string; now: string; before: string[] }[]): Promise<string[]> {
  const out = new Set<string>();
  for (let at = 0; at < files.length; at += 20) {
    const batch = files.slice(at, at + 20);
    const ids = await blobIds(repo, batch.flatMap((f) => [f.now, ...f.before]));
    const sized = [...new Set([...ids.values()].filter((v): v is { id: string; size: number } => !!v && v.size <= SCAN_BYTES).map((v) => v.id))];
    const bytes = new Map<string, Buffer | null>();
    for (const [n, b] of (await readBlobs(repo, sized)).entries()) bytes.set(sized[n]!, b);
    const text = (rev: string) => textOf(bytes.get(ids.get(rev)?.id ?? ''));
    for (const f of batch) {
      const now = text(f.now);
      if (now !== null && addsCredential(now, f.before.map(text).filter((t): t is string => t !== null))) out.add(f.path);
    }
  }
  return [...out];
}

/** Each revision's blob id and size; null when it isn't a blob there. */
async function blobIds(repo: string, revs: string[]): Promise<Map<string, { id: string; size: number } | null>> {
  const out = new Map<string, { id: string; size: number } | null>();
  const plain = revs.filter((r) => !r.includes('\n'));
  const lines = plain.length ? (await must(repo, ['cat-file', '--batch-check=%(objectname) %(objecttype) %(objectsize)'], 'comparing the files', { input: `${plain.join('\n')}\n`, timeout: 600_000 })).split('\n') : [];
  for (const [n, r] of plain.entries()) {
    const m = /^([0-9a-f]+) blob (\d+)$/.exec(lines[n] ?? '');
    out.set(r, m ? { id: m[1]!, size: Number(m[2]) } : null);
  }
  for (const r of revs) if (r.includes('\n')) {
    const id = await resolve(repo, r);
    const size = id ? Number((await git(repo, ['cat-file', '-s', id])).out) : 0;
    out.set(r, id ? { id, size } : null);
  }
  return out;
}

/** Credentials in the files commits GitHub lacks add or change: by name, or by content GitHub's own version hasn't got. */
async function commitSecrets(scratch: string, tips: string[], not: string): Promise<string[]> {
  const input = `${tips.join('\n')}\n${not}`;
  const objects = (await must(scratch, ['rev-list', '--objects', '--stdin'], 'looking for credentials', { input, timeout: 600_000 })).split('\n').filter(Boolean);
  const fresh = new Set(objects.map((l) => l.split(' ', 1)[0]!));
  const edge = (await must(scratch, ['rev-list', '--boundary', '--stdin'], 'looking for credentials', { input, timeout: 600_000 })).split('\n').flatMap((l) => (l.startsWith('-') ? [l.slice(1)] : []));
  // Every path a new blob has, in every new commit (rev-list names each blob once, whatever else it is called).
  const raw = (await must(scratch, ['log', '--stdin', '--format=', '--raw', '-z', '-m', '--root', '--no-renames', '--no-abbrev', '--no-ext-diff'], 'looking for credentials', { input, timeout: 600_000 })).split('\0');
  const seen = new Map<string, { path: string; id: string }>();
  for (const [n, l] of raw.entries()) {
    const id = /:\d{6} \d{6} [0-9a-f]+ ([0-9a-f]+) [AMT]$/.exec(l)?.[1];
    const p = raw[n + 1];
    if (id && p && fresh.has(id)) seen.set(`${id} ${p}`, { path: p, id });
  }
  const files = [...seen.values()];
  const named = files.filter((f) => credentialName(f.path)).map((f) => f.path);
  return [...new Set([...named, ...(await newSecrets(scratch, files.map((f) => ({ path: f.path, now: f.id, before: edge.slice(0, 8).map((c) => `${c}:${f.path}`) }))))])];
}

async function stashCredentials(root: string, commit: string): Promise<{ added: string[]; edited: string[] }> {
  const added: { path: string; now: string; before: string[] }[] = [];
  const edited: typeof added = [];
  // The working files, and the index (`^2`), which can hold a version that is neither.
  for (const c of [commit, `${commit}^2`]) {
    const list = async (filter: string) => split((await git(root, ['diff-tree', '-r', '-z', '--no-renames', '--name-only', `--diff-filter=${filter}`, `${commit}^1`, c])).out);
    for (const p of await list('A')) added.push({ path: p, now: `${c}:${p}`, before: [] });
    for (const p of await list('MT')) edited.push({ path: p, now: `${c}:${p}`, before: [`${commit}^1:${p}`] });
  }
  const third = await resolve(root, `${commit}^3`);
  if (third) for (const p of split(await must(root, ['ls-tree', '-r', '-z', '--name-only', third], 'reading a stash'))) added.push({ path: p, now: `${third}:${p}`, before: [] });
  return { added: [...new Set([...added.filter((f) => credentialName(f.path)).map((f) => f.path), ...(await newSecrets(root, added))])], edited: await newSecrets(root, edited) };
}

async function lfsPaths(wt: string, paths: string[]): Promise<string[]> {
  if (!paths.length) return [];
  const out = split(await must(wt, ['check-attr', '-z', '--stdin', 'filter'], 'checking Git LFS', { input: paths.join('\0') + '\0' }));
  return out.flatMap((v, i) => (i % 3 === 2 && v === 'lfs' ? [out[i - 2]!] : []));
}

/** LFS pointers in the objects the bundle would carry: their contents are not in git. */
async function lfsPointers(scratch: string, refs: string[], not: string): Promise<string[]> {
  const objects = (await must(scratch, ['rev-list', '--objects', ...refs], 'checking Git LFS', { input: not, timeout: 600_000 })).split('\n').filter(Boolean);
  const names = new Map(objects.map((l) => [l.split(' ', 1)[0]!, l.slice(l.indexOf(' ') + 1)]));
  const sizes = await must(scratch, ['cat-file', '--batch-check=%(objectname) %(objecttype) %(objectsize)'], 'checking Git LFS', { input: [...names.keys()].join('\n') + '\n', timeout: 600_000 });
  const small = sizes.split('\n').flatMap((l) => {
    const [id, type, size] = l.split(' ');
    return type === 'blob' && Number(size) >= 100 && Number(size) <= 1024 ? [id!] : [];
  });
  const bytes = await readBlobs(scratch, small);
  return small.filter((_id, n) => bytes[n]?.toString('utf8').startsWith('version https://git-lfs.github.com/spec/')).map((id) => names.get(id)!).slice(0, 20);
}

/**
 * What GitHub has now, asked rather than read from remote-tracking refs, which can name commits it has dropped. Heads this
 * machine hasn't fetched are brought into the scratch repository (best effort: without them the bundle is only larger).
 */
async function remoteHeads(root: string, scratch: string): Promise<{ have: string[]; tags: Set<string> }> {
  const ls = await git(root, ['ls-remote', '--heads', '--tags', 'origin'], { ownConfig: true, timeout: 60_000 });
  if (!ls.ok) throw new MoveProblem('network', 'Couldn’t ask GitHub which commits it already has. Check the connection and the GitHub login on this machine, then scan again.');
  const refs = ls.out.split('\n').filter(Boolean).map((l) => l.split('\t') as [string, string]);
  const known = async () => {
    const ids = [...new Set(refs.map(([c]) => c))];
    const out = await must(scratch, ['cat-file', '--batch-check=%(objectname) %(objecttype)'], 'comparing with GitHub', { input: ids.join('\n') + '\n' });
    return out.split('\n').flatMap((l) => (/ (?:commit|tag)$/.test(l) ? [l.split(' ')[0]!] : []));
  };
  let have = await known();
  const missing = refs.filter(([c, r]) => r.startsWith('refs/heads/') && !have.includes(c));
  const url = (await git(root, ['remote', 'get-url', 'origin'])).out.trim();
  if (missing.length && url) {
    const got = await git(scratch, ['fetch', '--quiet', '--no-tags', '--no-write-fetch-head', '--stdin', '--', url], { ownConfig: true, timeout: 300_000, input: missing.map(([, r]) => `+${r}:refs/shephrd-remote/${r.slice(11)}`).join('\n') + '\n' });
    if (got.ok) have = await known();
  }
  return { have, tags: new Set(refs.filter(([, r]) => r.startsWith('refs/tags/') && !r.endsWith('^{}')).map(([c, r]) => `${c} ${r}`)) };
}

/** Refs a move doesn't carry: tags GitHub doesn't have, notes and the like. Counted, so the review can say so. */
async function localRefs(root: string, remoteTags: Set<string>): Promise<MigrationExclusion[]> {
  const lines = (await must(root, ['for-each-ref', '--format=%(objectname) %(refname)'], 'listing refs')).split('\n').filter(Boolean);
  const tags = lines.filter((l) => l.includes(' refs/tags/') && !remoteTags.has(l));
  const others = lines.filter((l) => !/ refs\/(?:heads|remotes|tags)\/| refs\/stash$/.test(l));
  return [
    ...(tags.length ? [{ what: 'Tags GitHub doesn’t have', count: tags.length, reason: 'only branches, stashes and uncommitted work move; push the tags first' }] : []),
    ...(others.length ? [{ what: 'Other git refs', count: others.length, reason: 'only branches, stashes and uncommitted work move' }] : []),
  ];
}
