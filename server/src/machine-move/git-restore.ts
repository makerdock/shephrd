import fs from 'node:fs';
import path from 'node:path';
import type { MigrationGit } from '@shephrd/shared';
import { branchesOf, git, isNoSpace, must, MoveProblem, resolve, stashesOf, worktreesOf } from './git.ts';
import { commitTree, scratchRepo, snapshotTree } from './git-capture.ts';
import { readPlacePath } from './manifest.ts';
import type { Places } from './records.ts';

/**
 * The source's git state into the destination's checkout. Adds objects, refs, stashes and worktrees; nothing that was
 * there before is moved, overwritten or removed. Every path is written to the journal before it is made, so after a
 * restart the job knows which are its own.
 */

/** What a job knows it made. Saved before and after each thing. */
export interface RestoreJournal {
  /** Source branch → the branch it is here. */
  branches: Record<string, string>;
  /** The manifest's nth worktree, when this job made (or, in its own fresh clone, filled) it. */
  worktrees: Record<string, { path: string; state: 'setting' | 'done' }>;
  /** The manifest's nth worktree, when its uncommitted work was kept as a branch instead. */
  wip: Record<string, string>;
}
export const newJournal = (): RestoreJournal => ({ branches: {}, worktrees: {}, wip: {} });

export interface RestoreContext {
  root: string;
  places: Places;
  exportId: string;
  git: MigrationGit;
  /** The bundle's staged file; null when nothing was unpushed. */
  bundle: string | null;
  /** The clone this job made: the branch and commit it checked out. Null for a checkout that was already here. */
  fresh: { branch: string | null; head: string | null } | null;
  journal: RestoreJournal;
  save: () => void;
  /** Throws when the job was paused or cancelled. */
  check: () => void;
  /** A folder of the job's own for temporary files. */
  work: string;
}

const RESCAN = 'A commit this project builds on is no longer on GitHub. Scan it again on the old machine.';
const ns = (exportId: string) => `refs/shephrd-move/${exportId}`;
const isCommit = async (root: string, id: string) => (await git(root, ['cat-file', '-e', `${id}^{commit}`])).ok;

export async function restoreGit(c: RestoreContext): Promise<void> {
  const { root, git: g, journal: j } = c;
  if (c.bundle) {
    const ok = await git(root, ['bundle', 'verify', c.bundle]);
    if (!ok.ok) {
      if (/prerequisite|repository lacks/i.test(ok.err)) throw new MoveProblem('verify', RESCAN);
      throw new MoveProblem('verify', 'The unpushed work that arrived can’t be read. Try again.');
    }
    await must(root, ['-c', 'fetch.fsckObjects=true', 'fetch', '--quiet', '--no-tags', '--no-write-fetch-head', '--no-recurse-submodules', '--no-prune', '--', c.bundle, `+refs/shephrd-move/*:${ns(c.exportId)}/*`], 'bringing in the unpushed work', { code: 'verify', timeout: 30 * 60_000 });
  }
  const needed = new Set([...g.branches.map((b) => b.head), ...g.worktrees.flatMap((w) => [w.head, ...(w.snapshot ? [w.snapshot] : [])]), ...g.stashes.map((s) => s.commit)]);
  for (const id of needed) if (!(await isCommit(root, id))) throw new MoveProblem('verify', RESCAN);

  c.check();
  for (const b of g.branches) {
    if (j.branches[b.name]) continue;
    j.branches[b.name] = await placeBranch(c, b.name, b.head);
    c.save();
  }

  c.check();
  const have = new Set((await stashesOf(root)).map((s) => s.commit));
  // Oldest first: each one stored goes on top.
  for (const s of [...g.stashes].reverse()) {
    if (have.has(s.commit)) continue;
    await must(root, ['stash', 'store', '--quiet', '-m', s.message || 'stash', s.commit], 'restoring a stash');
  }

  for (let n = 0; n < g.worktrees.length; n++) {
    c.check();
    await placeWorktree(c, n);
  }
}

/** `name` at `head`, or beside it under `migrated/`. The branch a fresh clone of this job's made may move, once, unused. */
async function placeBranch(c: RestoreContext, name: string, head: string): Promise<string> {
  const { root, fresh } = c;
  const there = await branchesOf(root);
  const at = there.get(name);
  if (at === head) return name;
  if (at !== undefined && fresh && fresh.branch === name && fresh.head === at && !c.journal.worktrees[0]) {
    const clean = !(await must(root, ['status', '--porcelain', '--untracked-files=no'], 'reading the checkout')).trim();
    // What it leaves must still be on GitHub's side of the clone, so no commit loses its last name.
    const remote = (await git(root, ['for-each-ref', '--count=1', '--contains', at, 'refs/remotes/'])).out.trim();
    if (clean && remote) {
      const on = (await git(root, ['symbolic-ref', '--quiet', 'HEAD'])).out.trim() === `refs/heads/${name}`;
      if (on) await must(root, ['checkout', '--quiet', '--detach'], 'preparing the checkout');
      await must(root, ['update-ref', `refs/heads/${name}`, head, at], 'restoring a branch');
      // Back on it: a job stopped here must not leave the clone detached.
      if (on) await must(root, ['checkout', '--quiet', name, '--'], 'preparing the checkout');
      return name;
    }
  }
  return createBranch(root, at === undefined ? [name, `migrated/${name}`] : [`migrated/${name}`], head);
}

/** The first of `names` (then numbered) that is free or already this commit. Never moves one. */
async function createBranch(root: string, names: string[], commit: string): Promise<string> {
  const last = names[names.length - 1]!;
  const candidates = [...names, ...Array.from({ length: 98 }, (_, i) => `${last}-${i + 2}`)];
  for (const name of candidates) {
    const there = await branchesOf(root);
    if (there.get(name) === commit) return name;
    // Case: two names that differ only in case are one file on a Mac.
    if ([...there.keys()].some((b) => b.toLowerCase() === name.toLowerCase())) continue;
    const made = await git(root, ['update-ref', `refs/heads/${name}`, commit, '0'.repeat(commit.length)]);
    if (made.ok) return name;
    if (isNoSpace(made.err)) throw new MoveProblem('disk', 'The disk filled up while restoring a branch.');
  }
  throw new MoveProblem('conflict', `There are too many branches named like ${last} here. Rename or delete some.`);
}

const real = (p: string) => {
  try {
    return fs.realpathSync(p);
  } catch {
    return null;
  }
};

/** The worktree's path here, or null when it has none: a known place, with no symlink leading out of it. */
export function worktreePath(templated: string | null, places: Places): string | null {
  const at = readPlacePath(templated);
  const base = at && places[at.place];
  if (!at || !base) return null;
  // In the home folder, never a folder some program reads settings from (`~/.ssh`, `~/Library`): the path is another
  // machine's word. `~/.<tool>/worktrees/…` is where tools keep worktrees.
  if (at.place === 'home' && /^(?:\.|Library(?:\/|$))/i.test(at.rest) && !/^\.[\w-]+\/worktrees\/./.test(at.rest)) return null;
  const full = path.join(base, at.rest);
  // The nearest folder that exists decides where it would really land.
  let parent = path.dirname(full);
  while (!fs.lstatSync(parent, { throwIfNoEntry: false }) && path.dirname(parent) !== parent) parent = path.dirname(parent);
  const inside = real(parent);
  const anchor = real(base);
  if (!inside) return null;
  if (anchor) return inside === anchor || inside.startsWith(`${anchor}/`) ? full : null;
  // The place itself doesn't exist yet (no Session was ever spawned here).
  return base.startsWith(`${parent}/`) || base === parent ? full : null;
}

async function placeWorktree(c: RestoreContext, n: number): Promise<void> {
  const { root, git: g, journal: j } = c;
  const w = g.worktrees[n]!;
  const key = String(n);
  if (j.worktrees[key]?.state === 'done' || j.wip[key]) return;
  const branch = w.branch === null ? null : j.branches[w.branch]!;

  if (n === 0) {
    const started = j.worktrees[key]?.state === 'setting';
    const untouched = started || !(await must(root, ['status', '--porcelain'], 'reading the checkout')).trim();
    if (!c.fresh || !untouched) return keep(c, n);
    j.worktrees[key] = { path: root, state: 'setting' };
    c.save();
    if (started) await protect(c, n, root);
    await must(root, ['checkout', '--quiet', ...(started ? ['--force'] : []), ...(branch === null ? ['--detach', w.head] : [branch, '--'])], 'checking out the branch');
    if (w.snapshot) await setFiles(root, w.snapshot);
    j.worktrees[key].state = 'done';
    c.save();
    return;
  }

  // A clean worktree isn't made: reopening its Session adds it from the branch.
  if (!w.snapshot) return;
  const started = j.worktrees[key];
  const file = started?.path ?? worktreePath(w.path, c.places);
  if (!file) return keep(c, n);
  const list = await worktreesOf(root);
  const registered = list.find((x) => x.path === file || x.path === real(file));
  const exists = !!fs.lstatSync(file, { throwIfNoEntry: false });
  // Without its `.git` file a half-made folder isn't a worktree, and git would act on whatever repository is above it.
  if (exists && !(started && registered && fs.existsSync(path.join(file, '.git')))) {
    delete j.worktrees[key];
    return keep(c, n);
  }
  if (!exists && branch !== null && list.some((x) => !x.missing && x.branch === branch)) return keep(c, n);
  j.worktrees[key] = { path: file, state: 'setting' };
  c.save();
  if (!exists) {
    fs.mkdirSync(path.dirname(file), { recursive: true });
    await must(root, ['worktree', 'add', '--quiet', ...(started ? ['--force', '--force'] : []), ...(branch === null ? ['--detach', file, w.head] : [file, branch])], 'restoring a worktree', { timeout: 600_000 });
  } else {
    await protect(c, n, file);
    // Adding it stopped half way: git leaves it locked, possibly with no index.
    await git(root, ['worktree', 'unlock', file]);
    await must(file, ['checkout', '--quiet', '--force', ...(branch === null ? ['--detach', w.head] : [branch, '--'])], 'restoring a worktree', { timeout: 600_000 });
  }
  await setFiles(file, w.snapshot);
  j.worktrees[key].state = 'done';
  c.save();
}

const setFiles = (wt: string, snapshot: string) => must(wt, ['restore', `--source=${snapshot}`, '--worktree', '--', ':/'], 'restoring the uncommitted work', { timeout: 600_000 });

/** Before a half-set folder is set again: whatever is in it is committed under a private ref, in case someone worked there. */
async function protect(c: RestoreContext, n: number, wt: string): Promise<void> {
  const tree = await snapshotTree(wt, await worktreesOf(c.root), c.work, null);
  const known = [await resolve(wt, 'HEAD^{tree}'), c.git.worktrees[n]!.tree];
  if (known.includes(tree)) return;
  const commit = await commitTree(wt, tree, await resolve(wt, 'HEAD'), `Files before worktree ${n} was set again`);
  await must(c.root, ['update-ref', `${ns(c.exportId)}/before/${n}-${commit.slice(0, 12)}`, commit], 'keeping what was there');
}

/** A folder this job may not write to: its uncommitted work becomes a branch. */
async function keep(c: RestoreContext, n: number): Promise<void> {
  const w = c.git.worktrees[n]!;
  if (!w.snapshot) return;
  c.journal.wip[String(n)] = await createBranch(c.root, [`migrated/wip/${w.branch ?? `detached-${n}`}`], w.snapshot);
  c.save();
}

/** Work kept under another name, as the app lists it. */
export function renamedOf(g: MigrationGit, j: RestoreJournal): { from: string; to: string }[] {
  return [
    ...g.branches.flatMap((b) => (j.branches[b.name] && j.branches[b.name] !== b.name ? [{ from: b.name, to: j.branches[b.name]! }] : [])),
    ...Object.entries(j.wip).map(([n, to]) => ({ from: `${g.worktrees[Number(n)]!.branch ?? 'detached'} (uncommitted work)`, to })),
  ];
}

/** Whether everything in the manifest's git state is here: the heads found, and what is missing in words. */
export async function verifyGit(c: Pick<RestoreContext, 'root' | 'git' | 'journal' | 'work'>): Promise<{ heads: Record<string, string>; missing: string[] }> {
  const { root, git: g, journal: j } = c;
  const heads: Record<string, string> = {};
  const missing: string[] = [];
  const there = await branchesOf(root);
  for (const b of g.branches) {
    const at = there.get(j.branches[b.name] ?? b.name);
    if (at) heads[b.name] = at;
    if (at !== b.head) missing.push(`branch ${b.name}`);
  }
  const stashes = new Set((await stashesOf(root)).map((s) => s.commit));
  for (const s of g.stashes) {
    if (stashes.has(s.commit)) heads[`stash@{${s.position}}`] = s.commit;
    else missing.push(`stash@{${s.position}}`);
  }
  const all = await worktreesOf(root);
  const scratch = await scratchRepo(root, path.join(c.work, 'verify.git'));
  try {
    for (const [n, w] of g.worktrees.entries()) {
      if (!w.snapshot) continue;
      const name = w.branch ?? `worktree ${n}`;
      const made = j.worktrees[String(n)];
      const kept = j.wip[String(n)];
      let tree: string | null = null;
      if (made?.state === 'done' && fs.existsSync(path.join(made.path, '.git'))) tree = await snapshotTree(made.path, all, c.work, scratch).catch(() => null);
      else if (kept) tree = await resolve(root, `refs/heads/${kept}^{tree}`);
      if (tree) heads[`wip@{${n}}`] = tree;
      if (tree !== w.tree) missing.push(`uncommitted work of ${name}`);
    }
  } finally {
    fs.rmSync(scratch, { recursive: true, force: true });
  }
  return { heads, missing };
}

