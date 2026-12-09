import { after, before, describe, it } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { RootError, checkRoot, knownRoots, checkRepoUrl, checkCloneParent, cloneRepo, openWorkspaceRequest, isGithubHttps, githubCloneError, ghForCaller } from './open.ts';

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

describe('cloning a Workspace', () => {
  let base: string;
  let home: string;
  before(() => {
    base = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'shephrd-clone-')));
    home = path.join(base, 'home');
    fs.mkdirSync(path.join(home, 'code'), { recursive: true });
    fs.mkdirSync(path.join(base, 'outside'));
    fs.symlinkSync(path.join(base, 'outside'), path.join(home, 'escape'));
    fs.symlinkSync(path.join(home, 'code'), path.join(home, 'alias'));
  });
  after(() => fs.rmSync(base, { recursive: true, force: true }));
  const status = (code: number) => (error: unknown) => error instanceof RootError && error.status === code;

  it('normalizes HTTPS and SSH URLs while preserving scp relative paths', () => {
    assert.deepEqual(checkRepoUrl(' https://GitHub.com/octocat/Hello-World.git/ '), {
      url: 'https://github.com/octocat/Hello-World.git', name: 'Hello-World',
    });
    assert.deepEqual(checkRepoUrl('git@github.com:org/repo.git'), { url: 'git@github.com:org/repo.git', name: 'repo' });
    assert.deepEqual(checkRepoUrl('ssh://git@example.com:2222/org/repo'), { url: 'ssh://git@example.com:2222/org/repo', name: 'repo' });
  });

  it('rejects options, shell syntax, helper protocols, credentials and traversal before git runs', () => {
    for (const bad of [null, 12, {}, '', '--upload-pack=evil', '/tmp/repo', 'file:///tmp/repo',
      'ext::sh -c evil', 'git://host/repo', 'http://host/repo', 'https://host',
      'https://host/org/../repo', 'https://host/org/%2e%2e/repo', 'https://host/org/./repo',
      'https://host/org/.git', 'https://host/org/-repo', 'https://host/org/repo?x=1',
      'https://host/org/repo#main', 'https://user:secret@host/repo', 'https://token@host/repo',
      'ssh://-option/repo', 'ssh://git@host/org/repo;touch', 'git@host:org/$(id)', 'git@host:../repo',
      'https://host/org/repo\0', 'https://host/org/repo\nnext', 'https://host/org\\repo']) {
      assert.throws(() => checkRepoUrl(bad), status(400), JSON.stringify(bad));
    }
  });

  it('requires an existing absolute parent resolved inside home', () => {
    assert.equal(checkCloneParent(home, home), home);
    assert.equal(checkCloneParent(path.join(home, 'alias'), home), path.join(home, 'code'));
    for (const bad of ['~/code', 'code', `${home}/code/../code`, null]) {
      assert.throws(() => checkCloneParent(bad, home), status(400));
    }
    assert.throws(() => checkCloneParent(path.join(home, 'escape'), home), status(403));
    assert.throws(() => checkCloneParent(path.join(home, 'missing'), home), status(404));
    fs.writeFileSync(path.join(home, 'file'), '');
    assert.throws(() => checkCloneParent(path.join(home, 'file'), home), status(400));
  });

  it('clones with argv, isolated config and no hooks/templates/submodules, then opens the checked root', async () => {
    let called = false;
    const clone: typeof cloneRepo = (url, parent) => cloneRepo(url, parent, home, async (args, opts) => {
      called = true;
      const destination = path.join(home, 'code', 'repo');
      assert.deepEqual(args.slice(-6), ['clone', '--template=', '--no-recurse-submodules', '--', 'https://example.com/org/repo.git', destination]);
      assert.ok(args.includes('core.hooksPath=/dev/null'));
      assert.ok(args.includes('protocol.allow=never'));
      assert.ok(args.includes('http.followRedirects=false'));
      assert.equal(opts.cwd, path.join(home, 'code'));
      assert.equal(opts.shell, undefined);
      assert.equal(opts.env?.GIT_CONFIG_NOSYSTEM, '1');
      assert.equal(opts.env?.GIT_CONFIG_GLOBAL, '/dev/null');
      assert.equal(opts.env?.GIT_TERMINAL_PROMPT, '0');
      assert.match(opts.env?.GIT_SSH_COMMAND ?? '', /BatchMode=yes/);
      assert.ok(fs.existsSync(destination));
      fs.mkdirSync(path.join(destination, '.git'));
    });
    const result = await openWorkspaceRequest({ repoUrl: 'https://example.com/org/repo.git', parentDir: path.join(home, 'alias') }, async (root) => {
      assert.ok(called);
      assert.equal(checkRoot(root, { home, open: [] }), path.join(home, 'code', 'repo'));
      return { workspaceId: 'w-cloned', root: root as string };
    }, clone);
    assert.equal(result.workspaceId, 'w-cloned');
  });

  it('gives gh to github.com HTTPS URLs only, and explains a missing login', async () => {
    const seen: Record<string, unknown> = {};
    const run = (url: string) => openWorkspaceRequest({ repoUrl: url, parentDir: home }, async (r) => ({ workspaceId: 'w', root: r as string }),
      async (u, _p, _h, _r, opts) => { seen[u as string] = opts; return path.join(home, 'x'); }, () => '/usr/bin/gh');
    await run('https://github.com/makerdock/waykit');
    await run('https://example.com/org/repo.git');
    await run('git@github.com:makerdock/waykit.git');
    assert.equal((seen['https://github.com/makerdock/waykit'] as { gh?: string }).gh, '/usr/bin/gh');
    assert.equal((seen['https://example.com/org/repo.git'] as { gh?: string }).gh, undefined);
    assert.equal((seen['git@github.com:makerdock/waykit.git'] as { gh?: string }).gh, undefined);
    assert.equal(isGithubHttps('https://github.com/a/b'), true);
    assert.equal(isGithubHttps('https://github.com.evil.io/a/b'), false);
    const msg = githubCloneError("fatal: could not read Username for 'https://github.com': terminal prompts disabled");
    assert.match(msg, /wouldn’t let this login clone/);
    assert.doesNotMatch(msg, /https:/);
    assert.match(githubCloneError('fatal: unable to access: Could not resolve host'), /Could not clone the repository/);
  });

  it('keeps a phone-scope device\'s URL clone anonymous: the gh login is for the Mac and full-scope devices', async () => {
    const which = () => '/usr/bin/gh';
    assert.equal(ghForCaller(undefined, which), which);
    assert.equal(ghForCaller({ scope: 'full' }, which), which);
    assert.equal(ghForCaller({ scope: 'phone' }, which), null);
    // An unknown or missing scope is treated as the narrow one.
    assert.equal(ghForCaller({}, which), null);
    assert.equal(ghForCaller({ scope: 'other' }, which), null);

    const cloneAs = async (device: { scope?: string } | undefined) => {
      let seen: unknown;
      await openWorkspaceRequest({ repoUrl: 'https://github.com/someone/private-repo', parentDir: home },
        async (r) => ({ workspaceId: 'w', root: r as string }),
        async (_u, _p, _h, _r, opts) => { seen = opts; return path.join(home, 'x'); }, ghForCaller(device, which));
      return seen;
    };
    // Phone scope: the same options as before the gh login existed, so no credential helper and the generic 502 text.
    assert.deepEqual(await cloneAs({ scope: 'phone' }), {});
    assert.equal((await cloneAs({ scope: 'full' }) as { gh?: string }).gh, '/usr/bin/gh');
    assert.equal((await cloneAs(undefined) as { gh?: string }).gh, '/usr/bin/gh');
    // No resolver at all (the Supervisor's use) is anonymous too.
    let bare: unknown;
    await openWorkspaceRequest({ repoUrl: 'https://github.com/someone/private-repo', parentDir: home },
      async (r) => ({ workspaceId: 'w', root: r as string }),
      async (_u, _p, _h, _r, opts) => { bare = opts; return path.join(home, 'x'); });
    assert.deepEqual(bare, {});
  });

  it('a signed-in Mac without gh still gets the plain-English GitHub failure, and "not found" points at the URL too', async () => {
    let seen: { gh?: string; explain?: (s: string) => string } = {};
    await openWorkspaceRequest({ repoUrl: 'https://github.com/owner/typo-name', parentDir: home },
      async (r) => ({ workspaceId: 'w', root: r as string }),
      async (_u, _p, _h, _r, opts) => { seen = opts ?? {}; return path.join(home, 'x'); }, () => null);
    assert.equal(seen.gh, undefined);
    assert.equal(seen.explain, githubCloneError);
    const msg = githubCloneError("remote: Repository not found.\nfatal: repository 'https://github.com/owner/typo-name/' not found");
    assert.match(msg, /Check the URL/);
    assert.match(msg, /gh auth login/);
    assert.doesNotMatch(msg, /https:/);
  });

  it('refuses existing folders and dangling symlinks without invoking git or deleting anything', async () => {
    const run = async () => { assert.fail('git must not run'); };
    fs.mkdirSync(path.join(home, 'existing'));
    fs.symlinkSync(path.join(home, 'absent'), path.join(home, 'dangling'));
    for (const name of ['existing', 'dangling']) {
      await assert.rejects(cloneRepo(`https://host/${name}`, home, home, run), status(409));
      assert.ok(fs.lstatSync(path.join(home, name)));
    }
  });

  it('reserves the destination against concurrent clones and removes failed partial clones for retry', async () => {
    const url = 'https://host/concurrent';
    await assert.rejects(cloneRepo(url, home, home, async () => {
      await assert.rejects(cloneRepo(url, home, home), status(409));
      fs.writeFileSync(path.join(home, 'concurrent', 'partial'), 'data');
      throw new Error('private transport diagnostic');
    }), (error: unknown) => status(502)(error) && !(error as Error).message.includes('private transport diagnostic'));
    assert.equal(fs.existsSync(path.join(home, 'concurrent')), false);
    await cloneRepo(url, home, home, async () => { fs.mkdirSync(path.join(home, 'concurrent', '.git')); });
  });

  it('keeps a successful clone when opening fails, with a recovery path', async () => {
    await assert.rejects(openWorkspaceRequest({ repoUrl: 'https://host/recovery', parentDir: home }, async () => {
      throw new Error('herdr unavailable');
    }, (url, parent) => cloneRepo(url, parent, home, async () => {
      fs.mkdirSync(path.join(home, 'recovery', '.git'));
    })), (error: unknown) => status(502)(error) && (error as Error).message.includes(path.join(home, 'recovery')));
    assert.ok(fs.existsSync(path.join(home, 'recovery', '.git')));
  });

  it('preserves the existing root request and rejects mixed request forms', async () => {
    const open = async (root: unknown) => ({ workspaceId: 'w1', root: checkRoot(root, { home, open: [] }) });
    const root = path.join(home, 'code', 'repo');
    assert.equal((await openWorkspaceRequest({ root }, open)).root, root);
    await assert.rejects(openWorkspaceRequest({ root, repoUrl: 'https://host/repo', parentDir: home }, open), status(400));
    for (const bad of [null, [], 'text', 23, {}]) await assert.rejects(openWorkspaceRequest(bad, open), status(400));
  });
});
