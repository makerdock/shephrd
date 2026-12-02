import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { after, before, describe, it } from 'node:test';

/** The worktree sweep on real git repos in a temp data dir: what it removes, what it never does, and interruptions. */
const tmp = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'shephrd-sweep-')));
process.env.SHEPHRD_DATA_DIR = path.join(tmp, 'data');
const { WorktreeSweep, decide, inUse, keptCard, readProcesses, QUIET_MS } = await import('./sweep.ts');
const { emptyTrash, recover, retire, withWorktrees } = await import('./retire.ts');
const { linkedWorktree, listWorktrees, parseWorktreeList } = await import('./git.ts');
const { closeSession, closeTarget } = await import('../workspace-agent/sessions.ts');
const { closedWorktree, recordClosed } = await import('../workspace-agent/archive.ts');

const git = (cwd: string, ...a: string[]) => execFileSync('git', ['-C', cwd, '-c', 'user.name=t', '-c', 'user.email=t@t', ...a], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }).trim();
const root = path.join(tmp, 'repo');
const wts = path.join(tmp, 'data', 'worktrees');
const at = (name: string) => path.join(wts, 'repo', name);
const trash = () => (fs.existsSync(path.join(wts, '.trash')) ? fs.readdirSync(path.join(wts, '.trash')) : []);

function add(name: string, opts: { push?: boolean; commit?: boolean } = {}) {
  git(root, 'worktree', 'add', '-q', '-B', `feat/${name}`, at(name), 'origin/main');
  if (opts.commit) {
    fs.writeFileSync(path.join(at(name), `${name}.txt`), name);
    git(at(name), 'add', '.');
    git(at(name), 'commit', '-qm', name);
  }
  if (opts.push) git(at(name), 'push', '-q', 'origin', `feat/${name}`);
  return at(name);
}

function sweeper(over: Partial<ConstructorParameters<typeof WorktreeSweep>[0]> = {}) {
  return new WorktreeSweep({
    paneCwds: async () => [],
    processes: async () => ['/'],
    closed: () => ({ asWorktree: true }),
    mergedPr: async () => null,
    roots: () => [root],
    size: async (dirs) => new Map(dirs.map((d) => [d, 2_000_000_000])),
    now: () => Date.now() + 2 * QUIET_MS,
    ...over,
  });
}

before(() => {
  execFileSync('git', ['init', '-q', '--bare', '-b', 'main', path.join(tmp, 'origin.git')]);
  execFileSync('git', ['init', '-q', '-b', 'main', root]);
  fs.writeFileSync(path.join(root, '.gitignore'), 'node_modules/\n.env*\n');
  for (const f of ['a', 'b', 'c']) fs.writeFileSync(path.join(root, `${f}.txt`), f);
  git(root, 'add', '.');
  git(root, 'commit', '-qm', 'init');
  git(root, 'remote', 'add', 'origin', path.join(tmp, 'origin.git'));
  git(root, 'push', '-q', '-u', 'origin', 'main');
});
after(async () => {
  await emptyTrash();
  fs.rmSync(tmp, { recursive: true, force: true });
});

const clear = () => {
  for (const w of fs.existsSync(path.join(wts, 'repo')) ? fs.readdirSync(path.join(wts, 'repo')) : []) {
    try {
      git(root, 'worktree', 'unlock', at(w));
    } catch {
      // Not locked.
    }
    fs.rmSync(at(w), { recursive: true, force: true });
  }
  git(root, 'worktree', 'prune');
};

describe('decide', () => {
  const ok = { live: false, quiet: true, locked: null, submodules: false, changes: { edits: 0, missing: 0 }, unpushed: 0, branch: 'feat/x', closed: { asWorktree: true }, mergedPr: null, ignored: [] };
  const why = (over: object) => {
    const v = decide({ ...ok, ...over });
    return v.do === 'keep' ? v.why : v.do;
  };
  it('removes only finished, saved, quiet worktrees', () => {
    assert.equal(why({}), 'remove');
    assert.equal(why({ closed: null, mergedPr: 7 }), 'remove');
    assert.equal(why({ live: true }), 'busy');
    assert.equal(why({ quiet: false }), 'busy');
    assert.equal(why({ locked: '' }), 'locked');
    assert.equal(why({ locked: 'runs from here' }), 'locked: runs from here');
    assert.equal(why({ submodules: true }), 'has git submodules');
    assert.equal(why({ changes: { edits: 1, missing: 900 } }), '1 uncommitted file');
    assert.match(why({ closed: null }), /no closed Session or merged PR/);
    assert.equal(why({ ignored: ['.env'] }), 'files git ignores: .env');
  });
  it('a squash-merged branch keeps its commits; a detached HEAD would not', () => {
    assert.equal(why({ unpushed: 2 }), '2 unpushed commits');
    assert.equal(why({ unpushed: 2, mergedPr: 7 }), 'remove');
    assert.equal(why({ unpushed: 2, mergedPr: 7, branch: null }), '2 unpushed commits');
  });
  it('missing files are a cut-off removal only when it was closed as a worktree', () => {
    const changes = { edits: 0, missing: 838 };
    assert.equal(why({ changes }), 'remove');
    assert.equal(why({ changes, closed: { asWorktree: false } }), '838 files deleted but not committed');
    assert.equal(why({ changes, closed: null, mergedPr: 7 }), '838 files deleted but not committed');
  });
});

describe('sweep', () => {
  it('removes a closed, pushed worktree and keeps its branch', async () => {
    clear();
    add('done', { commit: true, push: true });
    fs.mkdirSync(path.join(at('done'), 'node_modules'));
    fs.writeFileSync(path.join(at('done'), 'node_modules', 'x'), 'x');
    assert.deepEqual((await sweeper().sweep({ dryRun: true })).removed, [at('done')]);
    assert.ok(fs.existsSync(at('done')), 'a dry run changes nothing');
    assert.deepEqual((await sweeper().sweep()).removed, [at('done')]);
    assert.ok(!fs.existsSync(at('done')));
    assert.equal((await listWorktrees(root)).length, 1);
    assert.ok(git(root, 'rev-parse', 'feat/done'));
    await emptyTrash();
    assert.deepEqual(trash(), []);
  });

  it('leaves edits, new files, unpushed commits, locks and lone ignored files, and lists them', async () => {
    clear();
    fs.writeFileSync(path.join(add('edit'), 'a.txt'), 'changed');
    fs.writeFileSync(path.join(add('new'), 'new.txt'), 'new');
    add('unpushed', { commit: true });
    git(root, 'worktree', 'lock', '--reason', 'live', add('locked'));
    fs.writeFileSync(path.join(add('env'), '.env.local'), 'K=1');
    fs.mkdirSync(at('remnant'));
    fs.writeFileSync(path.join(at('remnant'), 'x'), 'x');
    const s = sweeper();
    const out = await s.sweep();
    assert.deepEqual(out.removed, []);
    assert.deepEqual(Object.fromEntries(out.kept.map((k) => [path.basename(k.path), k.why])), {
      edit: '1 uncommitted file',
      env: 'files git ignores: .env.local',
      locked: 'locked: live',
      new: '1 uncommitted file',
      remnant: 'not a readable git worktree',
      unpushed: '1 unpushed commit',
    });
    assert.equal(s.keptFor(root).length, 6);
    assert.match(keptCard(s.keptFor(root))!.title, /^6 leftover worktrees, 12\.0 GB$/);
    assert.equal(fs.readFileSync(path.join(at('edit'), 'a.txt'), 'utf8'), 'changed');
  });

  it('a copied .env (same as the main checkout) does not hold it back', async () => {
    clear();
    fs.writeFileSync(path.join(root, '.env'), 'K=1');
    fs.writeFileSync(path.join(add('copied'), '.env'), 'K=1');
    assert.deepEqual((await sweeper().sweep()).removed, [at('copied')]);
  });

  it('a fresh branch (already on main) is never "merged"', async () => {
    clear();
    add('fresh');
    const out = await sweeper({ closed: () => null }).sweep();
    assert.deepEqual(out.removed, []);
    assert.match(out.kept[0]!.why, /no closed Session/);
  });

  it('leaves one somebody is in, or that was touched lately, silently', async () => {
    clear();
    add('a', { push: true });
    for (const over of [{ paneCwds: async () => [path.join(at('a'), 'sub')] }, { processes: async () => ['/', `node ${at('a')}/server.ts`] }, { now: Date.now }]) {
      const out = await sweeper(over).sweep();
      assert.deepEqual([out.removed, out.kept], [[], []]);
    }
  });

  it('skips everything when herdr or the process list cannot be read', async () => {
    clear();
    add('a', { push: true });
    for (const over of [{ paneCwds: async () => null }, { paneCwds: async () => Promise.reject(new Error('herdr down')) }, { processes: async () => null }, { processes: async () => [] }]) {
      assert.equal((await sweeper(over).sweep()).skipped, true);
    }
    assert.ok(fs.existsSync(at('a')));
  });

  it('someone walking in between the look and the removal stops it', async () => {
    clear();
    add('a', { push: true });
    let reads = 0;
    const out = await sweeper({ paneCwds: async () => (reads++ ? [at('a')] : []) }).sweep();
    assert.deepEqual([out.removed, out.kept], [[], []]);
    assert.ok(fs.existsSync(at('a')));
  });

  it('finishes a removal that was cut off halfway', async () => {
    clear();
    add('half', { commit: true, push: true });
    for (const f of ['a.txt', 'b.txt']) fs.rmSync(path.join(at('half'), f));
    assert.throws(() => git(root, 'worktree', 'remove', at('half')), 'git alone never removes it');
    assert.deepEqual((await sweeper({ closed: () => null, mergedPr: async () => 1 }).sweep()).removed, []);
    assert.deepEqual((await sweeper().sweep()).removed, [at('half')]);
  });
});

describe('retire', () => {
  it('a no from verify puts it back as it was', async () => {
    clear();
    add('a');
    fs.writeFileSync(path.join(at('a'), 'late.txt'), 'late');
    assert.equal(await withWorktrees(() => retire(at('a'), root, async (p) => (fs.existsSync(path.join(p, 'late.txt')) ? 'late edit' : null))), 'late edit');
    assert.equal(git(at('a'), 'status', '--porcelain'), '?? late.txt');
    assert.deepEqual(trash(), []);
  });

  it('refuses a locked one and anything that is not a Session worktree, changing nothing', async () => {
    clear();
    git(root, 'worktree', 'lock', add('l'));
    assert.match((await retire(at('l'), root))!, /git refused to move it/);
    assert.ok(fs.existsSync(path.join(at('l'), 'a.txt')));
    const outside = path.join(tmp, 'outside');
    git(root, 'worktree', 'add', '-q', '--detach', outside);
    assert.equal(await retire(outside, root), 'not a Session worktree');
    assert.equal(await retire(root, root), 'not a Session worktree');
    assert.ok(fs.existsSync(outside));
    git(root, 'worktree', 'remove', outside);
  });

  it('recovers from being cut off at each step', async () => {
    clear();
    // After the move: it goes back, edits and all.
    add('moved');
    fs.writeFileSync(path.join(at('moved'), 'wip.txt'), 'wip');
    const pending = path.join(wts, '.trash', 'pending-x');
    fs.mkdirSync(path.join(pending, 'repo'), { recursive: true });
    git(root, 'worktree', 'move', at('moved'), path.join(pending, 'repo', 'moved'));
    await recover([root]);
    assert.equal(git(at('moved'), 'status', '--porcelain'), '?? wip.txt');
    // After the rename to dead: the registration and the files go.
    add('dead');
    fs.mkdirSync(path.join(pending, 'repo'), { recursive: true });
    git(root, 'worktree', 'move', at('dead'), path.join(pending, 'repo', 'dead'));
    fs.renameSync(path.join(pending, 'repo', 'dead'), path.join(wts, '.trash', 'dead-x'));
    await recover([root]);
    await emptyTrash();
    assert.deepEqual(trash(), []);
    assert.deepEqual((await listWorktrees(root)).map((w) => w.path), [root, at('moved')]);
    git(root, 'worktree', 'add', '-q', at('dead'), 'feat/dead');
  });
});

describe('closing', () => {
  // A Session in its worktree as the fleet shows it; `session: null` is one whose stamps were lost.
  const session = (name: string, stamped: boolean) => ({ id: 't1', workspaceId: 'w1', name, level: 'project', leadPaneId: 'p1', spawned: [], session: stamped ? { inTab: true, branch: `feat/${name}`, path: at(name), herdrWorkspaceId: 'w1', requestId: null } : null, agents: [{ paneId: 'p1', cwd: at(name), kind: 'claude', status: 'idle', sessionId: null }] }) as never;
  const fleet = (panes: unknown[] = []) => ({ state: { workspaces: [{ id: 'w1', root }] }, snapshot: { panes }, transcriptSessionOf: () => null, orchestrators: () => [] }) as never;

  it('sees a worktree whose stamp was lost, so unsaved work still refuses the close', async () => {
    clear();
    fs.writeFileSync(path.join(add('lost'), 'wip.txt'), 'wip');
    const t = await closeTarget(fleet(), session('lost', false));
    assert.deepEqual([t.isWorktree, t.cwd, t.branch], [true, at('lost'), 'feat/lost']);
    const out = await closeSession(fleet(), session('lost', false), { reason: 'test' });
    assert.equal(out.closed, false);
    assert.match((out as { reason: string }).reason, /1 uncommitted file/);
  });

  it('never takes the main checkout or a worktree Shephrd did not make for a Session’s', async () => {
    const other = path.join(tmp, 'mine');
    git(root, 'worktree', 'add', '-q', '--detach', other);
    for (const cwd of [root, other]) {
      const o = { ...(session('x', false) as object), agents: [{ paneId: 'p1', cwd, kind: 'claude', status: 'idle' }] } as never;
      assert.equal((await closeTarget(fleet(), o)).isWorktree, false, cwd);
    }
    git(root, 'worktree', 'remove', other);
  });

  it('another tab in the worktree is noticed', async () => {
    clear();
    add('two');
    assert.equal((await closeTarget(fleet([{ tab_id: 't2', cwd: at('two') }]), session('two', true))).shared, true);
    assert.equal((await closeTarget(fleet([{ tab_id: 't1', cwd: at('two') }]), session('two', true))).shared, false);
  });

  it('closedWorktree: the newest record, unless reopened', () => {
    const rec = { workspaceId: 'w1', name: 'x', orchestratorId: 't1', agentKind: 'claude', agentSessionId: null, cwd: '/wt/x', branch: 'b', worktreeKept: false, kept: [], requestId: null, kind: null, prs: [], reason: 'r', auto: false };
    assert.equal(closedWorktree('/wt/x'), null);
    recordClosed({ ...rec, isWorktree: true } as never);
    assert.deepEqual(closedWorktree('/wt/x'), { asWorktree: true });
  });
});

it('small pieces', async () => {
  assert.equal(inUse('/w/a', ['/w/a-b', '/w/ab/c']), false);
  assert.equal(inUse('/w/a', ['node /w/ab/x /w/a/y.ts']), true);
  assert.deepEqual(parseWorktreeList('worktree /r\0HEAD x\0\0worktree /w\0locked\0\0worktree /v\0locked why\0\0'), [
    { path: '/r', locked: null },
    { path: '/w', locked: '' },
    { path: '/v', locked: 'why' },
  ]);
  assert.equal(await linkedWorktree(root), null);
  assert.equal(keptCard([]), null);
  assert.ok((await readProcesses())!.some((l) => l === process.cwd() || l.includes('node')), 'the live reader sees this process');
});
