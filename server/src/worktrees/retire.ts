import { spawn } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { config } from '../config.ts';
import { git, isUnder, listWorktrees, real } from './git.ts';

/**
 * Removing a Session's worktree (`<dataDir>/worktrees/<repo>/<branch>`) all at once. `git worktree remove` deletes the
 * files in place, so a removal cut off (it had a 60 s limit, and the server restarts) left a half-deleted worktree that
 * git then called dirty and never removed again. Here:
 *
 * 1. `git worktree move` into `.trash/pending-<id>/<repo>/<branch>`: one rename. It fails whole, changing nothing.
 * 2. `verify` looks at it there, where nothing can start in it any more. A no moves it back.
 * 3. The folder is renamed to `.trash/dead-<id>`, then git forgets the worktree. The branch is never deleted.
 * 4. `rm` empties `dead-*` in the background, at low priority, with no time limit; a later sweep finishes it.
 *
 * Cut off anywhere, `recover()` puts a pending one back or finishes a dead one.
 */

export const worktreesRoot = () => real(path.join(config.dataDir, 'worktrees'));
const trashDir = () => path.join(worktreesRoot(), '.trash');

/** Whether `p` is a worktree Shephrd makes (a Session's), and not the trash. */
export function isSessionWorktree(p: string): boolean {
  const root = worktreesRoot();
  const r = real(p);
  return r !== root && isUnder(r, root) && !isUnder(r, trashDir());
}

// One removal (or reopen) at a time: a reopen never finds its worktree halfway out the door.
let chain: Promise<unknown> = Promise.resolve();
export function withWorktrees<T>(fn: () => Promise<T>): Promise<T> {
  const next = chain.then(fn, fn);
  chain = next.catch(() => {});
  return next;
}

/** Null when it was removed, else why it stays. Call inside `withWorktrees`. `verify`: null to go on, else a reason. */
export async function retire(top: string, main: string, verify?: (at: string) => Promise<string | null>): Promise<string | null> {
  const root = worktreesRoot();
  const from = real(top);
  if (!isSessionWorktree(from)) return 'not a Session worktree';
  const pending = path.join(trashDir(), `pending-${randomUUID().slice(0, 8)}`);
  const at = path.join(pending, path.relative(root, from));
  fs.mkdirSync(path.dirname(at), { recursive: true });
  try {
    await git(main, ['worktree', 'move', from, at], 60_000);
  } catch (err) {
    fs.rmSync(pending, { recursive: true, force: true });
    return `git refused to move it: ${(err as { stderr?: string }).stderr?.trim().split('\n').at(-1) || (err as Error).message}`;
  }
  if (verify) {
    const no = await verify(at).catch((err: Error) => `couldn't be checked: ${err.message}`);
    if (no) {
      await putBack(main, at, from, pending);
      return no;
    }
  }
  const dead = path.join(trashDir(), path.basename(pending).replace('pending-', 'dead-'));
  fs.renameSync(at, dead);
  fs.rmSync(pending, { recursive: true, force: true });
  // The folder is gone from where git knows it: this only drops the registration. If it fails, `recover` does it.
  await git(main, ['worktree', 'remove', '--force', at]).catch((err) => console.error(`[worktrees] forget ${from}:`, (err as Error).message));
  emptyTrash();
  return null;
}

async function putBack(main: string, at: string, from: string, pending: string) {
  fs.mkdirSync(path.dirname(from), { recursive: true });
  await git(main, ['worktree', 'move', at, from], 60_000);
  fs.rmSync(pending, { recursive: true, force: true });
}

/** Finish what a restart cut off. Call inside `withWorktrees`. `mains`: the repos whose registrations to tidy. */
export async function recover(mains: string[]): Promise<void> {
  const root = worktreesRoot();
  for (const name of list(trashDir())) {
    if (!name.startsWith('pending-')) continue;
    const pending = path.join(trashDir(), name);
    for (const repo of list(pending)) {
      for (const branch of list(path.join(pending, repo))) {
        const at = path.join(pending, repo, branch);
        const from = path.join(root, repo, branch);
        if (fs.existsSync(from)) {
          console.error(`[worktrees] ${at} can't go back: ${from} exists`);
          continue;
        }
        try {
          const main = (await listWorktrees(at))[0]!.path;
          await putBack(main, at, from, pending);
        } catch (err) {
          console.error(`[worktrees] ${at} can't go back:`, (err as Error).message);
        }
      }
    }
    // Nothing in it (cut off before the move): only then. Never a worktree that couldn't be put back.
    if (!list(pending).some((repo) => list(path.join(pending, repo)).length)) fs.rmSync(pending, { recursive: true, force: true });
  }
  for (const main of mains) {
    try {
      for (const w of await listWorktrees(main)) {
        if (w.locked === null && isUnder(w.path, root) && !fs.existsSync(w.path)) await git(main, ['worktree', 'remove', '--force', w.path]);
      }
    } catch (err) {
      console.error(`[worktrees] tidying ${main}:`, (err as Error).message);
    }
  }
  emptyTrash();
}

function list(dir: string): string[] {
  try {
    return fs.readdirSync(dir);
  } catch {
    return [];
  }
}

let emptying: Promise<void> | null = null;
/** Delete `.trash/dead-*` in the background, one `rm` at a time at the lowest priority. Resolves when it's empty. */
export function emptyTrash(): Promise<void> {
  emptying ??= (async () => {
    const tried = new Set<string>();
    for (;;) {
      const next = list(trashDir()).find((n) => n.startsWith('dead-') && !tried.has(n));
      if (!next) return;
      tried.add(next);
      await new Promise<void>((done) => {
        const p = spawn('nice', ['-n', '20', '/bin/rm', '-rf', path.join(trashDir(), next)], { stdio: 'ignore' });
        p.on('error', (err) => (console.error('[worktrees] rm:', err.message), done()));
        p.on('exit', (code) => (code && console.error(`[worktrees] rm ${next} exited ${code}; the next sweep retries`), done()));
      });
    }
  })().finally(() => {
    emptying = null;
  });
  return emptying;
}
