import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { after, before, describe, it } from 'node:test';

/**
 * `sessions.ts` `unsavedFacts` against real git repos: what the close button and `closeSession` count as lost. The
 * module opens the SQLite store on import, so it is imported after pointing `SHEPHRD_DATA_DIR` at a temp folder.
 */
const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'shephrd-close-git-'));
process.env.SHEPHRD_DATA_DIR = path.join(tmp, 'data');
const { unsavedFacts, unsaved } = await import('../workspace-agent/sessions.ts');

const git = (cwd: string, ...a: string[]) => execFileSync('git', ['-C', cwd, '-c', 'user.name=t', '-c', 'user.email=t@t', ...a], { encoding: 'utf8' }).trim();
const root = path.join(tmp, 'repo');
const wt = (name: string) => path.join(tmp, 'wt', name);

describe('unsavedFacts', () => {
  before(() => {
    execFileSync('git', ['init', '-q', '--bare', '-b', 'main', path.join(tmp, 'origin.git')]);
    execFileSync('git', ['init', '-q', '-b', 'main', root]);
    fs.writeFileSync(path.join(root, 'README.md'), 'hi\n');
    git(root, 'add', '.');
    git(root, 'commit', '-qm', 'init');
    git(root, 'remote', 'add', 'origin', path.join(tmp, 'origin.git'));
    git(root, 'push', '-q', '-u', 'origin', 'main');
  });
  after(() => fs.rmSync(tmp, { recursive: true, force: true }));

  it('a fresh branch with no upstream and nothing of its own is safe', async () => {
    git(root, 'worktree', 'add', '-q', '-b', 'feat/fresh', wt('fresh'));
    assert.deepEqual(await unsavedFacts(wt('fresh')), { readable: true, uncommitted: 0, unpushed: 0, noUpstream: true });
    assert.deepEqual(await unsaved(wt('fresh')), []);
  });

  it('counts uncommitted files and commits on no remote', async () => {
    git(root, 'worktree', 'add', '-q', '-b', 'feat/dirty', wt('dirty'));
    fs.writeFileSync(path.join(wt('dirty'), 'a.ts'), 'x');
    git(wt('dirty'), 'add', 'a.ts');
    git(wt('dirty'), 'commit', '-qm', 'wip');
    fs.writeFileSync(path.join(wt('dirty'), 'b.ts'), 'y');
    fs.writeFileSync(path.join(wt('dirty'), 'c.ts'), 'z');
    assert.deepEqual(await unsavedFacts(wt('dirty')), { readable: true, uncommitted: 2, unpushed: 1, noUpstream: true });
    assert.deepEqual(await unsaved(wt('dirty')), ['2 uncommitted files', '1 unpushed commit (branch not pushed)']);
  });

  it('counts commits ahead of the upstream', async () => {
    git(root, 'worktree', 'add', '-q', '-b', 'feat/pushed', wt('pushed'));
    git(wt('pushed'), 'push', '-q', '-u', 'origin', 'feat/pushed');
    assert.deepEqual(await unsavedFacts(wt('pushed')), { readable: true, uncommitted: 0, unpushed: 0, noUpstream: false });
    git(wt('pushed'), 'commit', '-q', '--allow-empty', '-m', 'one');
    git(wt('pushed'), 'commit', '-q', '--allow-empty', '-m', 'two');
    assert.equal((await unsavedFacts(wt('pushed'))).unpushed, 2);
  });

  it('an unreadable checkout is reported as such', async () => {
    assert.deepEqual(await unsaved(path.join(tmp, 'nope')), ['not a readable git checkout']);
  });
});
