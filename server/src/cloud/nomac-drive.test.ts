import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { describe, it } from 'node:test';

const scripts = path.resolve(import.meta.dirname, '../../../mac/scripts');
const diskSh = path.join(scripts, 'nomac-disk.sh');
const nameSh = path.join(scripts, 'nomac-repo-name.sh');

const git = (cwd: string, ...a: string[]) =>
  execFileSync('git', ['-c', 'user.email=t@t', '-c', 'user.name=t', ...a], { cwd, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }).trim();

const repoName = (cwd: string, env: Record<string, string> = {}) =>
  spawnSync('bash', [nameSh], { cwd, encoding: 'utf8', env: { ...process.env, NOMAC_REPO_NAME: '', ...env } }).stdout.trim();

describe('nomac-repo-name.sh: one prefix for every worktree of a repo', () => {
  it('the main checkout and worktrees named feat-…-7e00, wt-…, int-… all give the origin repo name', () => {
    const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'nomac-name-')));
    const main = path.join(root, 'checkout');
    fs.mkdirSync(main);
    git(main, 'init', '-q', '-b', 'main');
    git(main, 'commit', '-q', '--allow-empty', '-m', 'x');
    git(main, 'remote', 'add', 'origin', 'https://github.com/makerdock/shephrd.git');
    const names = [repoName(main)];
    for (const w of ['feat-fix-thing-7e00', 'wt-0a1b', 'int-wave-2']) {
      git(main, 'worktree', 'add', '-q', '-b', `b-${w}`, path.join(root, w));
      names.push(repoName(path.join(root, w)));
    }
    assert.deepEqual(names, ['shephrd', 'shephrd', 'shephrd', 'shephrd']);
  });

  it('reads ssh, trailing-slash and no-.git origin URLs the same way', () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'nomac-name-'));
    git(root, 'init', '-q');
    git(root, 'remote', 'add', 'origin', 'x');
    for (const url of ['git@github.com:makerdock/shephrd.git', 'https://github.com/makerdock/shephrd/', 'https://github.com/makerdock/shephrd', 'ssh://git@h:22/o/shephrd.git', 'git@h:shephrd']) {
      git(root, 'remote', 'set-url', 'origin', url);
      assert.equal(repoName(root), 'shephrd', url);
    }
  });

  it('without an origin it is the main checkout\'s folder (also from a worktree), NOMAC_REPO_NAME overrides, odd characters are replaced', () => {
    const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'nomac-name-')));
    const main = path.join(root, 'my repo');
    fs.mkdirSync(main);
    git(main, 'init', '-q', '-b', 'main');
    git(main, 'commit', '-q', '--allow-empty', '-m', 'x');
    git(main, 'worktree', 'add', '-q', '-b', 'b', path.join(root, 'wt-1'));
    assert.equal(repoName(main), 'my-repo');
    assert.equal(repoName(path.join(root, 'wt-1')), 'my-repo');
    assert.equal(repoName(main, { NOMAC_REPO_NAME: 'custom' }), 'custom');
  });
});

/** A fake Mac drive like the one in nomac-run.test.ts, but with workspaces of any prefix. `df` counts used bytes x1024. */
function drive() {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'nomac-drive-'));
  const home = path.join(root, 'home');
  const src = path.join(home, 'drive', 'src');
  const leases = path.join(home, '.shephrd-nomac', 'leases');
  const bin = path.join(root, 'bin');
  fs.mkdirSync(src, { recursive: true });
  fs.mkdirSync(leases, { recursive: true });
  fs.mkdirSync(bin);
  fs.writeFileSync(
    path.join(bin, 'df'),
    `#!/bin/bash\nused=$(find "${src}" -type f -printf "%s\\n" | awk "{s+=\\$1} END {print int(s/1024)}")\nt=${100 * 1024 * 1024}\necho "Filesystem 1024-blocks Used Available Capacity Mounted"\necho "fake $t $used $((t - used * 1024)) 1% /"\n`,
    { mode: 0o755 },
  );
  /** A staged folder `name` with a `.build` of `mb` MB, last used `ageHours` ago. `legacy`: no manifest (staged before it existed). */
  const ws = (name: string, mb: number, ageHours: number, legacy = false) => {
    const d = path.join(src, name);
    fs.mkdirSync(path.join(d, 'mac', '.build'), { recursive: true });
    fs.writeFileSync(path.join(d, 'mac', 'Package.swift'), 'x');
    fs.writeFileSync(path.join(d, 'mac', '.build', 'obj'), Buffer.alloc(mb * 1024 * 1024));
    const t = new Date(Date.now() - ageHours * 3600_000);
    if (!legacy) {
      fs.writeFileSync(path.join(d, '.nomac-manifest'), 'mac/Package.swift\n');
      fs.utimesSync(path.join(d, '.nomac-manifest'), t, t);
    }
    fs.utimesSync(d, t, t);
    return d;
  };
  const lease = (key: string, ageMin = 0) => {
    const f = path.join(leases, key);
    fs.writeFileSync(f, 'x');
    const t = new Date(Date.now() - ageMin * 60_000);
    fs.utimesSync(f, t, t);
  };
  const run = (key: string, env: Record<string, string> = {}, cwd?: string) =>
    spawnSync('bash', [diskSh], {
      cwd,
      encoding: 'utf8',
      env: { ...process.env, PATH: `${bin}:${process.env.PATH}`, HOME: home, NOMAC_KEY: key, NOMAC_PREFIX: 'shephrd-', NOMAC_MIN_FREE_PCT: '0', ...env },
    });
  const has = (name: string) => fs.existsSync(path.join(src, name));
  return { src, ws, lease, run, has, leases, bin };
}

describe('nomac-disk.sh prunes every staged folder, whatever its prefix', () => {
  it('under the threshold: folders of all prefixes go oldest first (the cache step too), and stops once above it', () => {
    const d = drive();
    d.ws('feat-x-7e00-newest', 20, 1);
    d.ws('wt-0a1b-middle', 20, 3);
    d.ws('int-wave-oldest', 20, 5);
    d.ws('shephrd-cur', 20, 0);
    // 80 "GB" used, 20 free; need 50: `int-…` (20) is not enough, `wt-…` makes 60.
    const r = d.run('cur', { NOMAC_MIN_FREE_GB: '50', NOMAC_STALE_HOURS: '100000' });
    assert.equal(r.status, 0, r.stderr);
    assert.ok(!fs.existsSync(path.join(d.src, 'int-wave-oldest', 'mac', '.build')), 'oldest first');
    assert.ok(!fs.existsSync(path.join(d.src, 'wt-0a1b-middle', 'mac', '.build')));
    assert.ok(fs.existsSync(path.join(d.src, 'feat-x-7e00-newest', 'mac', '.build', 'obj')), 'stopped once there was room');
    assert.ok(fs.existsSync(path.join(d.src, 'shephrd-cur', 'mac', '.build', 'obj')), 'the Session\'s own folder is never touched');
  });

  it('drops whole stale folders of other prefixes, logging each name and its size and the total freed', () => {
    const d = drive();
    d.ws('feat-x-7e00-a', 3, 30);
    d.ws('wt-0a1b-b', 2, 50);
    d.ws('shephrd-fresh', 1, 2);
    d.ws('shephrd-cur', 1, 0);
    const r = d.run('cur', { NOMAC_MIN_FREE_GB: '1' });
    assert.equal(r.status, 0, r.stderr);
    assert.ok(!d.has('feat-x-7e00-a') && !d.has('wt-0a1b-b'));
    assert.ok(d.has('shephrd-fresh') && d.has('shephrd-cur'));
    assert.match(r.stderr, /nomac-disk: removed feat-x-7e00-a \(\d+\.\d GB, idle 30 h\)/);
    assert.match(r.stderr, /nomac-disk: removed wt-0a1b-b \(\d+\.\d GB, idle 50 h\)/);
    assert.match(r.stderr, /nomac-disk: freed 5\.0 GB \(2 old workspace\(s\), 0 build cache\(s\)\)/);
    assert.deepEqual(fs.readdirSync(d.src).filter((n) => n.startsWith('.')), [], 'no trash left behind');
  });

  it('a folder staged before the manifest existed (mac/Package.swift only) is pruned too; a hand-made folder never is', () => {
    const d = drive();
    d.ws('wt-old-legacy', 1, 100, true);
    const hand = path.join(d.src, 'my-notes');
    fs.mkdirSync(hand);
    fs.writeFileSync(path.join(hand, 'f'), 'x');
    const t = new Date(Date.now() - 1000 * 3600_000);
    fs.utimesSync(hand, t, t);
    const r = d.run('cur', { NOMAC_MIN_FREE_GB: '1' });
    assert.equal(r.status, 0, r.stderr);
    assert.ok(!d.has('wt-old-legacy'));
    assert.ok(d.has('my-notes'));
    // Even when the drive is full: not staged = not a candidate.
    const full = d.run('cur', { NOMAC_MIN_FREE_GB: '101' });
    assert.equal(full.status, 75);
    assert.ok(d.has('my-notes'));
  });

  it('the manifest is the last-use stamp: a stale-looking folder whose manifest is fresh stays', () => {
    const d = drive();
    const w = d.ws('wt-busy', 1, 60);
    const now = new Date();
    fs.utimesSync(path.join(w, '.nomac-manifest'), now, now);
    d.ws('wt-idle', 1, 60);
    const r = d.run('cur', { NOMAC_MIN_FREE_GB: '1' });
    assert.equal(r.status, 0, r.stderr);
    assert.ok(d.has('wt-busy') && !d.has('wt-idle'));
  });
});

describe('nomac-disk.sh never touches a folder that holds a live lease', () => {
  it('survives the 24 h rule, the gone-branch rule and the cache step, under any prefix and NoMac\'s -<12 hex> suffix', () => {
    const d = drive();
    d.ws('feat-x-7e00-my-branch', 30, 99);
    d.ws('wt-1-other-0123456789ab', 30, 99);
    d.ws('shephrd-my-branch2', 30, 99);
    d.lease('my-branch');
    d.lease('other');
    d.lease('my-branch2');
    d.ws('shephrd-cur', 1, 0);
    const r = d.run('cur', { NOMAC_MIN_FREE_GB: '99', NOMAC_LIVE: 'cur' });
    assert.equal(r.status, 75, 'nothing else could be freed');
    for (const n of ['feat-x-7e00-my-branch', 'wt-1-other-0123456789ab', 'shephrd-my-branch2']) {
      assert.ok(fs.existsSync(path.join(d.src, n, 'mac', '.build', 'obj')), n);
    }
  });

  it('a dead lease (not renewed for the TTL) does not protect', () => {
    const d = drive();
    d.ws('wt-dead', 1, 99);
    d.lease('dead', 30);
    d.ws('wt-live', 1, 99);
    d.lease('live');
    d.run('cur', { NOMAC_MIN_FREE_GB: '1' });
    assert.ok(!d.has('wt-dead') && d.has('wt-live'));
  });

  it('a lease taken between the listing and the delete wins (checked again under the lock)', () => {
    const d = drive();
    d.ws('wt-race', 1, 99);
    d.ws('wt-first', 1, 98);
    // `du` runs on a folder just before its lock: a stub takes the lease on `wt-race` then, after the listing saw none.
    const real = spawnSync('bash', ['-c', 'command -v du'], { encoding: 'utf8' }).stdout.trim();
    fs.writeFileSync(path.join(d.bin, 'du'), `#!/bin/bash\ntouch "${d.leases}/race"\nexec ${real} "$@"\n`, { mode: 0o755 });
    const r = d.run('cur', { NOMAC_MIN_FREE_GB: '1' });
    assert.equal(r.status, 0, r.stderr);
    assert.ok(d.has('wt-race'), 'leased meanwhile: kept');
    assert.ok(!d.has('wt-first'), 'only the leased folder is spared');
  });

  it('an unreadable lease book counts as everything leased', { skip: process.getuid?.() === 0 }, () => {
    const d = drive();
    d.ws('wt-a', 1, 99);
    fs.chmodSync(d.leases, 0o000);
    try {
      d.run('cur', { NOMAC_MIN_FREE_GB: '1' });
    } finally {
      fs.chmodSync(d.leases, 0o755);
    }
    assert.ok(d.has('wt-a'));
  });
});
