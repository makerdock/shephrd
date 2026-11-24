import { after, before, describe, it } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { RootError, checkRoot, knownRoots } from './open.ts';

/** A fake home with: repo/ (git), plain/ (no .git), wt/ (a worktree: .git is a file), link → repo, and a repo outside. */
describe('opening a Workspace: checkRoot / knownRoots', () => {
  let base: string;
  let home: string;
  let outside: string;

  before(() => {
    base = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'shephrd-open-')));
    home = path.join(base, 'home');
    outside = path.join(base, 'elsewhere');
    for (const d of ['repo/.git', 'other/.git', 'plain', 'wt']) fs.mkdirSync(path.join(home, d), { recursive: true });
    fs.writeFileSync(path.join(home, 'wt/.git'), 'gitdir: /somewhere/.git/worktrees/wt\n');
    fs.writeFileSync(path.join(home, 'file.txt'), 'x');
    fs.mkdirSync(path.join(outside, '.git'), { recursive: true });
    fs.symlinkSync(path.join(home, 'repo'), path.join(home, 'link'));
    fs.symlinkSync(outside, path.join(home, 'escape'));
  });
  after(() => fs.rmSync(base, { recursive: true, force: true }));

  const status = (input: unknown, open: { id: string; root: string | null }[] = []) => {
    try {
      checkRoot(input, { home, open });
      return 200;
    } catch (err) {
      assert.ok(err instanceof RootError, String(err));
      return err.status;
    }
  };

  it('accepts an existing repo under home, by absolute path or ~/, and returns its real path', () => {
    assert.equal(checkRoot(path.join(home, 'repo'), { home, open: [] }), path.join(home, 'repo'));
    assert.equal(checkRoot('~/repo', { home, open: [] }), path.join(home, 'repo'));
    assert.equal(checkRoot(`  ${home}/repo/  `, { home, open: [] }), path.join(home, 'repo'));
    // A symlink inside home is resolved to what it points at.
    assert.equal(checkRoot('~/link', { home, open: [] }), path.join(home, 'repo'));
  });

  it('refuses bad input (400)', () => {
    for (const bad of [undefined, null, 42, {}, '', '   ', 'repo', './repo', `${home}/repo\0`, 'x'.repeat(1025)]) {
      assert.equal(status(bad), 400, JSON.stringify(bad));
    }
    assert.equal(status(path.join(home, 'file.txt')), 400);
  });

  it('refuses traversal (400), even when it would land inside home', () => {
    assert.equal(status(`${home}/plain/../repo`), 400);
    assert.equal(status('~/../home/repo'), 400);
    assert.equal(status(`${home}/repo/..`), 400);
  });

  it('refuses anything outside home (403), including home itself and a symlink that leads out', () => {
    assert.equal(status(outside), 403);
    assert.equal(status('~/escape'), 403);
    assert.equal(status(home), 403);
    assert.equal(status('~'), 403);
    assert.equal(status('/'), 403);
  });

  it('refuses a missing folder (404), a folder that is not a repo, and a linked worktree (422)', () => {
    assert.equal(status('~/nope'), 404);
    assert.equal(status('~/plain'), 422);
    assert.equal(status('~/wt'), 422);
  });

  it('refuses a repo that is already open (409, with its Workspace id), matching through symlinks', () => {
    const open = [{ id: 'w1', root: path.join(home, 'repo') }];
    assert.equal(status('~/repo', open), 409);
    assert.equal(status('~/link', open), 409);
    try {
      checkRoot('~/repo', { home, open });
    } catch (err) {
      assert.equal((err as RootError).workspaceId, 'w1');
    }
    assert.equal(status('~/other', open), 200);
  });

  it('knownRoots: repos a Workspace agent ran in, newest first, once each, minus open, missing and outside ones', () => {
    const db = new DatabaseSync(':memory:');
    db.exec(`CREATE TABLE workspace_agents (workspace_id TEXT PRIMARY KEY, session_id TEXT NOT NULL, root TEXT NOT NULL, updated_at INTEGER NOT NULL)`);
    const add = db.prepare(`INSERT INTO workspace_agents VALUES (?, 's', ?, ?)`);
    add.run('a', path.join(home, 'repo'), 100);
    add.run('b', path.join(home, 'repo'), 300); // the same repo under an older herdr id
    add.run('c', path.join(home, 'other'), 200);
    add.run('d', path.join(home, 'gone'), 400);
    add.run('e', outside, 500);
    add.run('f', path.join(home, 'plain'), 600);

    const known = knownRoots(db, { home, open: [], name: (root) => (root.endsWith('other') ? 'Other' : null) });
    assert.deepEqual(known, [
      { root: path.join(home, 'repo'), name: 'repo', lastSeenAt: 300 },
      { root: path.join(home, 'other'), name: 'Other', lastSeenAt: 200 },
    ]);
    const withOpen = knownRoots(db, { home, open: [{ id: 'w9', root: path.join(home, 'repo') }] });
    assert.deepEqual(withOpen.map((k) => k.name), ['other']);
  });
});
