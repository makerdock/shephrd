import assert from 'node:assert/strict';
import { execFileSync, spawn, spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { after, describe, it } from 'node:test';
import { nomacFooter } from './nomac.ts';

/** Every temp dir a test makes (each ~6 MB of staged copies; a loop of runs filled the disk), removed when the file is done. */
const tmpRoots: string[] = [];
const mkTmp = (prefix: string) => {
  const d = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  tmpRoots.push(d);
  return d;
};
after(() => {
  for (const d of tmpRoots) fs.rmSync(d, { recursive: true, force: true });
});

const scripts = path.resolve(import.meta.dirname, '../../../mac/scripts');
const runSh = path.join(scripts, 'nomac-run.sh');
const leaseSh = path.join(scripts, 'nomac-lease.sh');
const diskSh = path.join(scripts, 'nomac-disk.sh');

/**
 * A fake NoMac account with ONE Mac that every "box" (repo dir) shares. `$FAKE` holds the account (the `mac` file exists while a
 * Mac runs, `log` records every call as `<folder> <args>`), `$FAKE/machome` is the Mac's home (its leases, its ~/drive/src
 * folders). `exec` runs the command there with the folder's name as project folder, like the real one; `sync` copies the
 * folder; `pull` fails once the Mac is gone. A Mac started by another folder shows as `running_elsewhere` until `attach`.
 */
function world() {
  const root = mkTmp('nomac-world-');
  const fake = path.join(root, 'fake');
  const bin = path.join(root, 'bin');
  fs.mkdirSync(path.join(fake, 'machome', 'drive', 'src'), { recursive: true });
  fs.mkdirSync(bin);
  fs.writeFileSync(
    path.join(bin, 'nomac'),
    `#!/bin/bash
f=$(basename "$PWD")
echo "$f $*" >> "$FAKE/log"
proj="$FAKE/machome/drive/src/$f"
case "$1" in
  status)
    if [ -s "$FAKE/statusflap" ] && [ "$(cat "$FAKE/statusflap")" -gt 0 ]; then echo $(( $(cat "$FAKE/statusflap") - 1 )) > "$FAKE/statusflap"; echo "Run nomac start to allocate or reconcile your Mac." >&2; exit 1
    elif [ -e "$FAKE/statusgarbage" ]; then echo "502 bad gateway"
    elif [ ! -e "$FAKE/mac" ] && [ -e "$FAKE/statustext" ]; then echo "Run nomac start to allocate or reconcile your Mac."; exit 1
    elif [ ! -e "$FAKE/mac" ] && [ -e "$FAKE/statuserr" ]; then echo "Run nomac start to allocate or reconcile your Mac." >&2; exit 1
    elif [ ! -e "$FAKE/mac" ]; then echo '{"session":null}'
    elif [ -e "$FAKE/attached.$f" ]; then echo '{"session":{"id":"ses_fake","state":"ready"}}'
    else echo '{"session":null,"running_elsewhere":"ses_fake"}'; fi ;;
  start) [ -e "$FAKE/mac" ] && { echo "a Mac is running elsewhere" >&2; exit 1; }; touch "$FAKE/mac" "$FAKE/attached.$f" ;;
  attach)
    if [ -s "$FAKE/booting" ]; then n=$(cat "$FAKE/booting"); if [ "$n" -gt 0 ]; then echo $((n - 1)) > "$FAKE/booting"; exit 1; fi; fi
    touch "$FAKE/attached.$f" ;;
  stop) [ -e "$FAKE/mac" ] || exit 1; rm -rf "$FAKE/mac" "$FAKE/machome/.shephrd-nomac" "$FAKE"/attached.* ;;
  sync) [ -e "$FAKE/mac" ] || { echo "no Mac" >&2; exit 1; }; rm -rf "$proj"; mkdir -p "$proj"; cp -R . "$proj" ;;
  exec)
    # Like ssh: the caller's env does not travel, only what the script sends.
    [ -e "$FAKE/mac" ] || { echo "no Mac" >&2; exit 1; }
    shift; [ "$1" = --wait ] && shift 2; shift
    mkdir -p "$proj"; cd "$proj" && env -u NOMAC_MIN_FREE_GB -u NOMAC_MIN_FREE_PCT -u NOMAC_STALE_HOURS HOME="$FAKE/machome" NOMAC_LEASE_TTL_MIN=15 "$@"; exit $? ;;
  pull) [ -e "$FAKE/mac" ] || { echo "the Mac is gone" >&2; exit 1; }; [ -n "$PULL_FAIL" ] && exit 1; [ -n "$(ls -A "$proj/$2" 2>/dev/null)" ] && { mkdir -p "$2"; cp -R "$proj/$2/." "$2/"; }; true ;;
esac
exit 0
`,
    { mode: 0o755 },
  );
  // The Mac's drive has room, whatever this machine's disk has.
  fs.writeFileSync(path.join(bin, 'df'), '#!/bin/bash\necho H; echo "fake 1000000000 1000 999999000 1% /"\n', { mode: 0o755 });
  const env = { ...process.env, PATH: `${bin}:${process.env.PATH}`, FAKE: fake, NOMAC_POLL_SECS: '0.1', NOMAC_HEARTBEAT_SECS: '1', NOMAC_WAIT_SECS: '8', NOMAC_WS_ROOT: path.join(root, 'ws'), HOME: path.join(root, 'boxhome') };
  /** A box: a git repo (same name for every box, like /data/work/shephrd) on `branch`. */
  const box = (branch: string, files: Record<string, string> = {}) => {
    const repo = path.join(root, branch.replaceAll('/', '_'), 'shephrd');
    fs.mkdirSync(repo, { recursive: true });
    execFileSync('git', ['init', '-q', '-b', branch], { cwd: repo });
    fs.mkdirSync(path.join(repo, 'mac', 'scripts'), { recursive: true });
    fs.copyFileSync(path.join(scripts, 'nomac-prune.sh'), path.join(repo, 'mac', 'scripts', 'nomac-prune.sh'));
    fs.copyFileSync(leaseSh, path.join(repo, 'mac', 'scripts', 'nomac-lease.sh'));
    fs.copyFileSync(diskSh, path.join(repo, 'mac', 'scripts', 'nomac-disk.sh'));
    fs.copyFileSync(path.join(scripts, 'nomac-repo-name.sh'), path.join(repo, 'mac', 'scripts', 'nomac-repo-name.sh'));
    for (const [f, c] of Object.entries({ 'a.txt': 'x', ...files })) fs.writeFileSync(path.join(repo, f), c);
    const args = (a: string[], extra: Record<string, string> = {}) => [{ cwd: repo, env: { ...env, ...extra }, encoding: 'utf8' as const }, ['bash', runSh, ...a]] as const;
    return {
      repo,
      run: (a: string[], extra: Record<string, string> = {}) => {
        const [o, c] = args(a, extra);
        return spawnSync(c[0], c.slice(1), o);
      },
      /** Same, in the background: resolves when it exits. */
      start: (a: string[], extra: Record<string, string> = {}) => {
        const [o, c] = args(a, extra);
        let stderr = '';
        const done = new Promise<{ status: number | null; stderr: string }>((res) => {
          const p = spawn(c[0], c.slice(1), o);
          p.stderr.on('data', (d) => (stderr += d));
          p.on('close', (status) => res({ status, stderr }));
        });
        /** `live()`: what it has written to stderr so far. */
        return Object.assign(done, { live: () => stderr });
      },
    };
  };
  const log = () => (fs.existsSync(path.join(fake, 'log')) ? fs.readFileSync(path.join(fake, 'log'), 'utf8').trim().split('\n') : []);
  const count = (verb: string) => log().filter((l) => l.split(' ')[1] === verb).length;
  return { fake, root, ws: env.NOMAC_WS_ROOT, home: env.HOME, box, log, count, running: () => fs.existsSync(path.join(fake, 'mac')), macHome: path.join(fake, 'machome') };
}

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
/** Poll `cond` every 20 ms until it holds; fail with `what` after `ms` (generous: it only matters when something is really stuck). */
async function waitFor(cond: () => boolean, what: string, ms = 60_000) {
  const end = Date.now() + ms;
  while (!cond()) {
    if (Date.now() > end) assert.fail(what);
    await sleep(20);
  }
}

describe('nomac-run.sh: Sessions share one Mac by lease (fake NoMac account)', () => {
  it('two Sessions overlap: one is done and the Mac keeps running; the last one done stops it, and exactly one Mac was started', async () => {
    const w = world();
    const a = w.box('fix/a');
    const b = w.box('fix/b');
    // A's command holds until the test says so; B starts once A is really running (it holds its lease), finishes first and says
    // --done. Marker files, not sleeps: under load A's staging can take any time, and a fixed delay either misses the overlap or ends it.
    const started = path.join(w.root, 'a-started');
    const release = path.join(w.root, 'a-release');
    const runA = a.start(['--done', `touch '${started}'; while [ ! -e '${release}' ]; do sleep 0.05; done; echo A-ran > nomac-out/a.txt`]);
    await waitFor(() => fs.existsSync(started), 'A never started its command');
    const rb = b.run(['--done', 'echo B-ran > nomac-out/b.txt']);
    fs.writeFileSync(release, '');
    assert.equal(rb.status, 0, rb.stderr);
    assert.match(rb.stderr, /lease released; the Mac stays up for the other Sessions/);
    assert.equal(w.count('stop'), 0, 'B must not stop the Mac A still holds');
    assert.ok(w.running());
    const ra = await runA;
    assert.equal(ra.status, 0, ra.stderr);
    assert.match(ra.stderr, /last lease released, stopping the Mac/);
    assert.equal(w.count('stop'), 1);
    assert.equal(w.count('start'), 1, 'one Mac for both Sessions (B attached instead of starting its own)');
    assert.equal(w.count('attach'), 1);
    assert.ok(!w.running());
    // A's result came back before the stop.
    assert.equal(fs.readFileSync(path.join(a.repo, 'nomac-out', 'a.txt'), 'utf8').trim(), 'A-ran');
    assert.equal(fs.readFileSync(path.join(b.repo, 'nomac-out', 'b.txt'), 'utf8').trim(), 'B-ran');
  });

  it('each Session works in its own folder on the Mac, so its build never sees another branch\'s files', () => {
    const w = world();
    const a = w.box('feat/a', { 'only-a.swift': 'a' });
    const b = w.box('feat/b', { 'only-b.swift': 'b' });
    assert.equal(a.run(['ls > nomac-out/ls.txt']).status, 0);
    assert.equal(b.run(['--done', 'ls > nomac-out/ls.txt']).status, 0);
    const lsA = fs.readFileSync(path.join(a.repo, 'nomac-out', 'ls.txt'), 'utf8');
    const lsB = fs.readFileSync(path.join(b.repo, 'nomac-out', 'ls.txt'), 'utf8');
    assert.match(lsA, /only-a\.swift/);
    assert.doesNotMatch(lsA, /only-b/);
    assert.match(lsB, /only-b\.swift/);
    assert.doesNotMatch(lsB, /only-a/);
    const folders = new Set(w.log().filter((l) => / sync /.test(l)).map((l) => l.split(' ')[0]));
    assert.deepEqual([...folders].sort(), ['shephrd-feat-a', 'shephrd-feat-b']);
    // A is still holding its lease (no --done): the Mac is up, and B's --done did not stop it.
    assert.ok(w.running());
    assert.equal(w.count('stop'), 0);
  });

  it('plain-text "Run nomac start" (no Mac on the account) starts one instead of waiting forever', () => {
    const w = world();
    fs.writeFileSync(path.join(w.fake, 'statustext'), '');
    const r = w.box('fix/a').run(['--done', 'echo ran > nomac-out/a.txt']);
    assert.equal(r.status, 0, r.stderr);
    assert.equal(w.count('start'), 1);
    assert.match(r.stderr, /no Mac running, starting one/);
  });

  it('the "Run nomac start" text on stderr with exit 1 and empty stdout also starts a Mac', () => {
    const w = world();
    fs.writeFileSync(path.join(w.fake, 'statuserr'), '');
    const r = w.box('fix/a').run(['--done', 'echo ran > nomac-out/a.txt']);
    assert.equal(r.status, 0, r.stderr);
    assert.equal(w.count('start'), 1);
  });

  it('the text and then {"session":null,"running_elsewhere":…} (as seen from one box) attaches instead of giving up', () => {
    const w = world();
    fs.writeFileSync(path.join(w.fake, 'mac'), '');
    fs.writeFileSync(path.join(w.fake, 'statusflap'), '2');
    const r = w.box('fix/a').run(['--done', 'echo ran > nomac-out/a.txt']);
    assert.equal(r.status, 0, r.stderr);
    assert.match(r.stderr, /attaching to the running Mac ses_fake/);
    assert.equal(w.count('attach'), 1);
  });

  it('an unusable status answer is retried a bounded number of times, then fails loudly', () => {
    const w = world();
    fs.writeFileSync(path.join(w.fake, 'statusgarbage'), '');
    const r = w.box('fix/a').run(['echo hi'], { NOMAC_MAX_UNKNOWN: '3' });
    assert.equal(r.status, 70, r.stderr);
    assert.match(r.stderr, /no usable answer 4 times in a row/);
    assert.equal(w.count('start'), 0);
  });

  it('a Mac another client started (status: session null, running_elsewhere) is attached and leased, not waited out or duplicated', () => {
    const w = world();
    fs.writeFileSync(path.join(w.fake, 'mac'), ''); // running, but this folder has not attached it
    const r = w.box('fix/a').run(['--done', 'echo ran > nomac-out/a.txt']);
    assert.equal(r.status, 0, r.stderr);
    assert.match(r.stderr, /attaching to the running Mac ses_fake/);
    assert.match(r.stderr, /lease taken on Mac ses_fake/);
    assert.equal(w.count('attach'), 1);
    assert.equal(w.count('start'), 0);
  });

  it('when attach keeps failing, the wrapper says why instead of waiting in silence', () => {
    const w = world();
    fs.writeFileSync(path.join(w.fake, 'mac'), '');
    fs.writeFileSync(path.join(w.fake, 'booting'), '1000');
    const r = w.box('fix/a').run(['echo hi'], { NOMAC_WAIT_SECS: '1' });
    assert.equal(r.status, 75, r.stderr);
    assert.match(r.stderr, /nomac attach said:/);
  });

  it('a Mac that is still starting is waited for, not duplicated', () => {
    const w = world();
    // Another folder started the Mac; attaching fails twice while it boots.
    fs.writeFileSync(path.join(w.fake, 'mac'), '');
    fs.writeFileSync(path.join(w.fake, 'booting'), '2');
    const r = w.box('fix/c').run(['--done', 'true']);
    assert.equal(r.status, 0, r.stderr);
    assert.equal(w.count('start'), 0);
    assert.equal(w.count('attach'), 3);
    assert.doesNotMatch(r.stderr, /cannot stat|No such file/, 'a command that wrote nothing to the out dir is not an error');
    assert.match(r.stderr, /is not ready yet, waiting/);
  });

  it('a crashed holder times out: its stale lease does not keep the Mac alive past the last live Session', () => {
    const w = world();
    const b = w.box('fix/b');
    assert.equal(b.run(['true']).status, 0); // the Mac is up and B holds a lease
    const leases = path.join(w.macHome, '.shephrd-nomac', 'leases');
    const dead = path.join(leases, 'crashed-session');
    fs.writeFileSync(dead, 'x');
    const old = new Date(Date.now() - 2 * 3600_000);
    fs.utimesSync(dead, old, old);
    const r = b.run(['--done', 'true']);
    assert.equal(r.status, 0, r.stderr);
    assert.equal(w.count('stop'), 1);
    assert.ok(!w.running());
  });

  it('a live lease from a Session that did not say --done keeps the Mac up for the others', () => {
    const w = world();
    assert.equal(w.box('fix/a').run(['true']).status, 0);
    const rb = w.box('fix/b').run(['--done', 'true']);
    assert.equal(rb.status, 0, rb.stderr);
    assert.equal(w.count('stop'), 0);
    assert.ok(w.running());
  });

  it('while a release is stopping the Mac, a new Session waits and then starts a fresh one instead of losing its run', async () => {
    const w = world();
    const a = w.box('fix/a');
    assert.equal(a.run(['true']).status, 0);
    // The Mac is "closing" (A released the last lease; its `nomac stop` has not happened yet).
    fs.writeFileSync(path.join(w.macHome, '.shephrd-nomac', 'closing'), '');
    const b = w.box('fix/b');
    const rb = b.start(['--done', 'echo hi'], { NOMAC_POLL_SECS: '2' });
    // B has been told "closing" once it says so; it then sleeps a poll (2 s here) before it asks again, and the stop lands in that gap.
    await waitFor(() => /being stopped by another Session/.test(rb.live()), 'B never saw "closing"');
    // The stop lands; B's next try starts a new Mac.
    fs.rmSync(path.join(w.fake, 'mac'));
    fs.rmSync(path.join(w.fake, 'machome', '.shephrd-nomac'), { recursive: true });
    const r = await rb;
    assert.equal(r.status, 0, r.stderr);
    assert.match(r.stderr, /being stopped by another Session/);
    assert.equal(w.count('start'), 2);
  });

  it('pulls the out dir before it stops, keeps the command\'s exit code, and a failed pull only warns', () => {
    const w = world();
    const r = w.box('fix/a').run(['--done', 'echo x > nomac-out/f; exit 7']);
    assert.equal(r.status, 7);
    const verbs = w.log().map((l) => l.split(' ')[1]);
    assert.ok(verbs.indexOf('pull') < verbs.indexOf('stop'), verbs.join(','));
    assert.match(r.stderr, /pulled nomac-out\/ from the Mac to .*\/shephrd\/nomac-out\//);
    const w2 = world();
    const r2 = w2.box('fix/a').run(['--done', 'true'], { PULL_FAIL: '1' });
    assert.equal(r2.status, 0);
    assert.match(r2.stderr, /WARNING: could not pull nomac-out\//);
    assert.equal(w2.count('stop'), 1);
  });

  it('NOMAC_OUT is absolute: a `cd mac` before writing to it still lands in ./nomac-out', () => {
    const w = world();
    const b = w.box('fix/abs');
    fs.mkdirSync(path.join(b.repo, 'mac'), { recursive: true });
    const r = b.run(['cd mac && echo hi > $NOMAC_OUT/x.txt && echo "$NOMAC_OUT" > $NOMAC_OUT/v.txt']);
    assert.equal(r.status, 0, r.stderr);
    assert.equal(fs.readFileSync(path.join(b.repo, 'nomac-out', 'x.txt'), 'utf8'), 'hi\n');
    assert.ok(!fs.existsSync(path.join(b.repo, 'mac', 'nomac-out')));
    const v = fs.readFileSync(path.join(b.repo, 'nomac-out', 'v.txt'), 'utf8').trim();
    assert.match(v, /^\/.*\/shephrd-fix-abs\/nomac-out$|^\/.*\/nomac-out$/);
    const r2 = b.run(['--out', 'shots', 'cd mac && echo s > $NOMAC_OUT/s.txt']);
    assert.equal(r2.status, 0, r2.stderr);
    assert.equal(fs.readFileSync(path.join(b.repo, 'shots', 's.txt'), 'utf8'), 's\n');
  });

  it('the out dir is emptied on the Mac at the start of every call', () => {
    const w = world();
    const b = w.box('fix/wipe');
    b.run(['echo a > $NOMAC_OUT/old.txt']);
    assert.ok(fs.existsSync(path.join(b.repo, 'nomac-out', 'old.txt')));
    b.run(['echo b > $NOMAC_OUT/new.txt']);
    assert.ok(!fs.existsSync(path.join(b.repo, 'nomac-out', 'old.txt')));
    assert.ok(fs.existsSync(path.join(b.repo, 'nomac-out', 'new.txt')));
  });

  it('the old `$PWD/$NOMAC_OUT` habit is rescued into ./nomac-out with a warning, from the root and from mac/, and keeps the exit code', () => {
    const w = world();
    const b = w.box('fix/stray');
    fs.mkdirSync(path.join(b.repo, 'mac'), { recursive: true });
    for (const cd of ['', 'cd mac && ']) {
      const r = b.run([`${cd}o=$PWD/$NOMAC_OUT; mkdir -p $o; echo y > $o/y${cd ? 'm' : 'r'}.txt; exit 3`]);
      assert.equal(r.status, 3);
      assert.match(r.stderr, /WARNING: files were written to .*doubles the path/);
      assert.equal(fs.readFileSync(path.join(b.repo, 'nomac-out', `y${cd ? 'm' : 'r'}.txt`), 'utf8'), 'y\n');
    }
  });

  it('--out picks another dir; an absolute or escaping dir is refused before anything runs', () => {
    const w = world();
    assert.match(w.box('fix/a').run(['--out', 'shots', 'true']).stderr, /pulled shots\//);
    for (const bad of ['/tmp/x', '../x']) {
      const w2 = world();
      const r = w2.box('fix/a').run(['--out', bad, 'true']);
      assert.equal(r.status, 64);
      assert.deepEqual(w2.log(), []);
    }
  });

  it('the brief and the docs say: just call nomac-run.sh; --done on the last run; never fetch files by restarting', () => {
    for (const where of ['box', 'local'] as const) {
      const t = nomacFooter(where);
      assert.match(t, /nomac-run\.sh/);
      assert.match(t, /--done/);
      assert.match(t, /lease/);
      assert.match(t, /NEVER `nomac stop`/);
      assert.doesNotMatch(t, /--stop|nomac status/);
    }
    const doc = fs.readFileSync(path.resolve(import.meta.dirname, '../../../docs/nomac.md'), 'utf8');
    assert.match(doc, /nomac-out/);
    assert.match(doc, /lease/);
    assert.match(doc, /--done/);
  });
});

describe('nomac-run.sh never deletes files that are not its own', () => {
  it('refuses an --out that holds tracked files, before it touches anything', () => {
    const w = world();
    const a = w.box('fix/out', { 'b.txt': 'b' });
    execFileSync('git', ['add', '-A'], { cwd: a.repo });
    fs.writeFileSync(path.join(a.repo, 'mac', 'new.swift'), 'uncommitted');
    for (const out of ['mac', './mac/', '.', './', 'b.txt', '.git', './.git/hooks']) {
      const r = a.run(['--out', out, 'true']);
      assert.equal(r.status, 64, `${out}: ${r.stderr}`);
      assert.match(r.stderr, /would be deleted/);
    }
    assert.ok(fs.existsSync(path.join(a.repo, 'mac', 'new.swift')) && fs.existsSync(path.join(a.repo, '.git', 'HEAD')));
    assert.deepEqual(w.log(), []);
    const r = a.run(['--done', '--out', 'mac/shots', 'echo x > "$NOMAC_OUT/s.txt"']);
    assert.equal(r.status, 0, r.stderr);
    assert.equal(fs.readFileSync(path.join(a.repo, 'mac', 'shots', 's.txt'), 'utf8'), 'x\n');
  });

  it('refuses a staging folder that is a link, instead of emptying what it points to', () => {
    const w = world();
    const a = w.box('fix/linked');
    const other = path.join(w.root, 'other');
    fs.mkdirSync(other);
    fs.writeFileSync(path.join(other, 'keep.txt'), 'keep');
    fs.mkdirSync(w.ws);
    fs.symlinkSync(other, path.join(w.ws, 'shephrd-fix-linked'));
    const r = a.run(['true']);
    assert.equal(r.status, 1);
    assert.match(r.stderr, /symbolic link/);
    assert.deepEqual(fs.readdirSync(other), ['keep.txt']);
  });
});

describe('nomac-run.sh stages the worktree as hard links on its own disk (Linux)', { skip: process.platform !== 'linux' }, () => {
  const old = (f: string) => {
    const t = new Date(Date.now() - 3 * 3600_000);
    fs.utimesSync(f, t, t);
  };
  const record = (w: ReturnType<typeof world>, name: string) => path.join(w.ws, `.${name}.from`);
  const ino = (f: string) => fs.statSync(f).ino;

  it('defaults to ~/.shephrd/nomac-ws, not $TMPDIR, and links instead of copying', () => {
    const w = world();
    const a = w.box('fix/links');
    const tmp = path.join(w.root, 'tmp');
    fs.mkdirSync(tmp);
    fs.mkdirSync(w.home);
    const r = a.run(['--done', 'true'], { NOMAC_WS_ROOT: '', TMPDIR: tmp });
    assert.equal(r.status, 0, r.stderr);
    const staged = path.join(w.home, '.shephrd', 'nomac-ws', 'shephrd-fix-links', 'a.txt');
    assert.equal(ino(staged), ino(path.join(a.repo, 'a.txt')));
    assert.deepEqual(fs.readdirSync(tmp), []);
  });

  it('makes the folders private, since ~/.shephrd may not exist yet', () => {
    const w = world();
    fs.mkdirSync(w.home);
    assert.equal(w.box('fix/mode').run(['--done', 'true'], { NOMAC_WS_ROOT: '' }).status, 0);
    for (const d of ['.shephrd', '.shephrd/nomac-ws']) assert.equal(fs.statSync(path.join(w.home, d)).mode & 0o777, 0o700, d);
  });

  it('follows the worktree: a new, replaced, swapped and deleted file, and an earlier full copy', () => {
    const w = world();
    const a = w.box('fix/links', { 'b.txt': 'b', 'gone.txt': 'g' });
    const ws = path.join(w.ws, 'shephrd-fix-links');
    fs.mkdirSync(ws, { recursive: true });
    fs.writeFileSync(path.join(ws, 'a.txt'), 'an old copy');
    assert.equal(a.run(['true']).status, 0);
    const at = (f: string) => path.join(a.repo, f);
    fs.renameSync(at('a.txt'), at('c.txt'));
    fs.renameSync(at('b.txt'), at('a.txt'));
    fs.writeFileSync(at('b.txt'), 'new b');
    fs.rmSync(at('gone.txt'));
    const r = a.run(['--done', 'true']);
    assert.equal(r.status, 0, r.stderr);
    for (const [f, text] of [['a.txt', 'b'], ['b.txt', 'new b'], ['c.txt', 'x']] as const) {
      assert.equal(fs.readFileSync(at(f), 'utf8'), text, 'the worktree itself is never written to');
      assert.equal(ino(path.join(ws, f)), ino(at(f)), f);
    }
    assert.ok(!fs.existsSync(path.join(ws, 'gone.txt')));
  });

  it('copying (another disk) never writes through an old hard link into the worktree', () => {
    const w = world();
    const a = w.box('fix/copy', { 'b.txt': 'b' });
    assert.equal(a.run(['true']).status, 0);
    const at = (f: string) => path.join(a.repo, f);
    fs.renameSync(at('a.txt'), at('c.txt'));
    fs.writeFileSync(at('a.txt'), 'new a');
    // A `cp` that cannot link, as across disks.
    const real = execFileSync('bash', ['-c', 'command -v cp'], { encoding: 'utf8' }).trim();
    fs.writeFileSync(path.join(w.root, 'bin', 'cp'), `#!/bin/bash\ncase " $* " in *" -lf "*) exit 1 ;; esac\nexec ${real} "$@"\n`, { mode: 0o755 });
    const r = a.run(['--done', 'true']);
    assert.equal(r.status, 0, r.stderr);
    assert.equal(fs.readFileSync(at('c.txt'), 'utf8'), 'x');
    const staged = path.join(w.ws, 'shephrd-fix-copy', 'a.txt');
    assert.equal(fs.readFileSync(staged, 'utf8'), 'new a');
    assert.notEqual(ino(staged), ino(at('a.txt')));
  });

  it('attaches to a Mac started from the old folder of the same branch, and leaves that folder alone', () => {
    const w = world();
    const a = w.box('fix/move');
    const oldRoot = path.join(w.root, 'oldtmp', 'nomac-ws');
    assert.equal(a.run(['true'], { NOMAC_WS_ROOT: oldRoot }).status, 0);
    // The real CLI knows a folder by its path; the fake one by its name, so forget it here.
    fs.rmSync(path.join(w.fake, 'attached.shephrd-fix-move'));
    const r = a.run(['true']);
    assert.equal(r.status, 0, r.stderr);
    assert.match(r.stderr, /attaching to the running Mac ses_fake/);
    assert.equal(w.count('start'), 1);
    assert.ok(fs.existsSync(path.join(oldRoot, 'shephrd-fix-move', 'a.txt')));
  });

  it('deletes the folders of a removed worktree and a deleted branch once idle, and no other', () => {
    const w = world();
    const cur = w.box('fix/cur');
    const git = (repo: string, ...a: string[]) => execFileSync('git', ['-c', 'user.name=T', '-c', 'user.email=t@t', ...a], { cwd: repo, stdio: 'pipe' });
    const names = ['removed', 'branch-gone', 'branch-kept', 'just-used', 'running', 'open'];
    const boxes = Object.fromEntries(names.map((n) => [n, w.box(n)]));
    for (const n of names) assert.equal(boxes[n]!.run(['true']).status, 0);
    for (const n of names) if (n !== 'just-used') old(record(w, `shephrd-${n}`));
    for (const n of ['removed', 'just-used', 'running']) fs.rmSync(boxes[n]!.repo, { recursive: true });
    for (const n of ['branch-gone', 'branch-kept']) {
      git(boxes[n]!.repo, 'commit', '-q', '--allow-empty', '-m', 'x');
      git(boxes[n]!.repo, 'checkout', '-q', '-b', 'next');
    }
    git(boxes['branch-gone']!.repo, 'branch', '-q', '-D', 'branch-gone');
    // Not this script's, or not what its record says: an unrecorded folder, a link out of the root, a record that names no folder in it.
    const outside = path.join(w.root, 'outside');
    for (const d of [path.join(w.ws, 'shephrd-unrecorded'), outside]) fs.mkdirSync(d);
    fs.symlinkSync(outside, path.join(w.ws, 'shephrd-link'));
    for (const n of ['shephrd-link', '.', '']) {
      fs.writeFileSync(record(w, n), '/nowhere\n\n');
      old(record(w, n));
    }
    const holder = spawn('flock', ['-s', record(w, 'shephrd-running'), 'sleep', '30'], { stdio: 'ignore', detached: true });
    try {
      for (let i = 0; i < 100 && spawnSync('flock', ['-xn', record(w, 'shephrd-running'), 'true']).status === 0; i++) spawnSync('sleep', ['0.05']);
      const r = cur.run(['--done', 'true']);
      assert.equal(r.status, 0, r.stderr);
      assert.deepEqual(
        fs.readdirSync(w.ws).filter((n) => !n.startsWith('.')).sort(),
        ['shephrd-branch-kept', 'shephrd-fix-cur', 'shephrd-just-used', 'shephrd-link', 'shephrd-open', 'shephrd-running', 'shephrd-unrecorded'],
      );
      assert.ok(!fs.existsSync(record(w, 'shephrd-removed')) && !fs.existsSync(record(w, 'shephrd-branch-gone')));
      assert.ok(fs.existsSync(outside));
      assert.ok(fs.existsSync(path.join(boxes['branch-gone']!.repo, 'a.txt')), 'a hard link goes, the worktree\'s file stays');
      assert.match(r.stderr, /deleted the old staging folder shephrd-removed/);
    } finally {
      process.kill(-holder.pid!, 'SIGKILL');
    }
  });
});

describe('nomac-lease.sh (the lease book on the Mac)', () => {
  const book = () => {
    const home = mkTmp('nomac-lease-');
    const lease = (...a: string[]) => {
      const r = spawnSync('bash', [leaseSh, ...a], { encoding: 'utf8', env: { ...process.env, HOME: home } });
      return { code: r.status, out: r.stdout.trim() };
    };
    return { home, lease };
  };

  it('two Sessions overlap; the first releases and the Mac keeps running; the last releases and it is told to stop', () => {
    const { lease } = book();
    assert.deepEqual(lease('acquire', 'a'), { code: 0, out: 'leased 1' });
    assert.deepEqual(lease('acquire', 'b'), { code: 0, out: 'leased 2' });
    assert.deepEqual(lease('release', 'a'), { code: 0, out: 'held 1' });
    assert.deepEqual(lease('release', 'b'), { code: 0, out: 'stop' });
  });

  it('renewing is idempotent and releasing twice never counts a Session twice', () => {
    const { lease } = book();
    lease('acquire', 'a');
    assert.equal(lease('acquire', 'a').out, 'leased 1');
    lease('acquire', 'b');
    assert.equal(lease('release', 'a').out, 'held 1');
    assert.equal(lease('release', 'a').out, 'held 1');
  });

  it('a holder that crashed (no renewal for the TTL) counts for nothing', () => {
    const { home, lease } = book();
    lease('acquire', 'crashed');
    lease('acquire', 'b');
    const f = path.join(home, '.shephrd-nomac', 'leases', 'crashed');
    const old = new Date(Date.now() - 20 * 60_000);
    fs.utimesSync(f, old, old);
    assert.equal(lease('list').out.split('\n').filter((l) => l.startsWith('crashed')).length, 0);
    assert.equal(lease('release', 'b').out, 'stop');
  });

  it('after the last release, acquiring says closing (exit 75) until the Mac is gone; a stale closing mark expires', () => {
    const { home, lease } = book();
    lease('acquire', 'a');
    lease('release', 'a');
    assert.deepEqual(lease('acquire', 'b'), { code: 75, out: 'closing' });
    const closing = path.join(home, '.shephrd-nomac', 'closing');
    const old = new Date(Date.now() - 10 * 60_000);
    fs.utimesSync(closing, old, old);
    assert.equal(lease('acquire', 'b').out, 'leased 1');
  });

  it('refuses a key that could escape the book, and deletes nothing itself (nomac-disk.sh prunes), only touching its own folder', () => {
    const { home, lease } = book();
    assert.equal(lease('acquire', '../x').code, 64);
    const src = path.join(home, 'drive', 'src');
    const old = new Date(Date.now() - 5 * 86_400_000);
    for (const d of ['shephrd-old', 'shephrd-a', 'other-old', 'shephrd-a-0123456789ab']) {
      fs.mkdirSync(path.join(src, d), { recursive: true });
      fs.utimesSync(path.join(src, d), old, old);
    }
    lease('acquire', 'a', 'shephrd-');
    assert.deepEqual(fs.readdirSync(src).sort(), ['other-old', 'shephrd-a', 'shephrd-a-0123456789ab', 'shephrd-old']);
    // Its own folder (also NoMac's suffixed name) was touched; the others were not.
    assert.ok(fs.statSync(path.join(src, 'shephrd-a')).mtimeMs > old.getTime() + 86_400_000);
    assert.ok(fs.statSync(path.join(src, 'shephrd-a-0123456789ab')).mtimeMs > old.getTime() + 86_400_000);
    assert.ok(Math.abs(fs.statSync(path.join(src, 'shephrd-old')).mtimeMs - old.getTime()) < 1000);
  });
});

/**
 * A fake Mac drive: `~/drive/src` holds `shephrd-<key>` workspaces, each with a `.build` of `mb` MB. A fake `df` reports the
 * drive as 100 GB of which what is under `src` is used, so free space really rises when the script deletes.
 */
function drive() {
  const root = mkTmp('nomac-disk-');
  const src = path.join(root, 'home', 'drive', 'src');
  const leases = path.join(root, 'home', '.shephrd-nomac', 'leases');
  const bin = path.join(root, 'bin');
  fs.mkdirSync(src, { recursive: true });
  fs.mkdirSync(leases, { recursive: true });
  fs.mkdirSync(bin);
  // Used space is the files' apparent size (not block-rounded, so exact on any filesystem) x1024, so a 1 MB file takes 1 "GB" of the 100 "GB" drive and the tests stay small.
  fs.writeFileSync(path.join(bin, 'df'), `#!/bin/bash\nused=$(find "${src}" -type f -printf "%s\\n" | awk "{s+=\\$1} END {print int(s/1024)}")\nt=${100 * 1024 * 1024}\necho "Filesystem 1024-blocks Used Available Capacity Mounted"\necho "fake $t $used $((t - used * 1024)) 1% /"\n`, { mode: 0o755 });
  const ws = (key: string, mb: number, ageHours = 0) => {
    const d = path.join(src, `shephrd-${key}`);
    fs.mkdirSync(path.join(d, 'mac', '.build'), { recursive: true });
    fs.writeFileSync(path.join(d, 'mac', 'Package.swift'), 'x');
    fs.writeFileSync(path.join(d, 'mac', '.build', 'obj'), Buffer.alloc(mb * 1024 * 1024));
    const t = new Date(Date.now() - ageHours * 3600_000);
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
      env: { ...process.env, PATH: `${bin}:${process.env.PATH}`, HOME: path.join(root, 'home'), NOMAC_KEY: key, NOMAC_PREFIX: 'shephrd-', NOMAC_MIN_FREE_PCT: '0', ...env },
    });
  const has = (key: string, f = '') => fs.existsSync(path.join(src, `shephrd-${key}`, f));
  return { ws, lease, run, has };
}

describe('nomac-disk.sh: the Mac drive keeps room for a build (fake drive tree)', () => {
  it('treats `<folder>-<12 hex>` (NoMac\'s name when another local folder claimed the plain one) as the same Session', () => {
    const d = drive();
    const own = d.ws('cur-0123456789ab', 1, 30);
    d.ws('held-0123456789ab', 1, 30);
    d.lease('held');
    d.ws('gone-0123456789ab', 1, 30);
    d.ws('open-0123456789ab', 1, 2);
    const r = d.run('cur', { NOMAC_MIN_FREE_GB: '1', NOMAC_LIVE: 'cur open' }, own);
    assert.equal(r.status, 0, r.stderr);
    assert.ok(d.has('cur-0123456789ab') && d.has('held-0123456789ab') && d.has('open-0123456789ab'));
    assert.ok(!d.has('gone-0123456789ab'));
  });

  // The fake df counts every used byte x1024, so a 1 MB `.build` takes 1 "GB" of a 100 "GB" drive.
  it('does nothing, and prints nothing, while there is room (df only)', () => {
    const d = drive();
    d.ws('old', 5, 100);
    const r = d.run('cur', { NOMAC_MIN_FREE_GB: '10', NOMAC_STALE_HOURS: '100000' });
    assert.equal(r.status, 0, r.stderr);
    assert.equal(r.stderr, '');
    assert.ok(d.has('old', 'mac/.build/obj'));
  });

  it('under the threshold: deletes other workspaces\' .build least recently used first, and stops once above it', () => {
    const d = drive();
    d.ws('newest', 20, 1);
    d.ws('middle', 20, 3);
    d.ws('oldest', 20, 5);
    d.ws('cur', 20, 0);
    // 80 "GB" used, 20 free; need 50 free: removing `oldest` (40) is not enough? 20+20=40 <50, `middle` too: 60.
    const r = d.run('cur', { NOMAC_MIN_FREE_GB: '50', NOMAC_STALE_HOURS: '100000' });
    assert.equal(r.status, 0, r.stderr);
    assert.ok(!d.has('oldest', 'mac/.build'), 'LRU first');
    assert.ok(!d.has('middle', 'mac/.build'));
    assert.ok(d.has('newest', 'mac/.build/obj'), 'stopped once there was room');
    assert.ok(d.has('oldest', 'mac/Package.swift'), 'sources of a kept workspace stay; only the cache goes');
    assert.ok(d.has('cur', 'mac/.build/obj'), 'the current workspace is never touched');
    assert.match(r.stderr, /^nomac-disk: freed 40\.0 GB \(0 old workspace\(s\), 2 build cache\(s\)\); 60\.0 GB free\n$/);
  });

  it('never touches a workspace with a live lease; a dead lease does not protect', () => {
    const d = drive();
    d.ws('held', 30, 9);
    d.ws('dead', 30, 8);
    d.ws('cur', 10, 0);
    d.lease('held');
    d.lease('dead', 30);
    const r = d.run('cur', { NOMAC_MIN_FREE_GB: '50', NOMAC_STALE_HOURS: '100000' });
    assert.equal(r.status, 0, r.stderr);
    assert.ok(d.has('held', 'mac/.build/obj'));
    assert.ok(!d.has('dead', 'mac/.build'));
  });

  it('drops whole workspaces untouched for over 24 h (no lease) even with room, and ones whose branch is gone from origin', () => {
    const d = drive();
    d.ws('stale', 1, 30);
    d.ws('stale-leased', 1, 30);
    d.lease('stale-leased');
    d.ws('gone', 1, 2);
    d.ws('gone-just-now', 1, 0.1);
    d.ws('open', 1, 2);
    d.ws('cur', 1, 0);
    const r = d.run('cur', { NOMAC_MIN_FREE_GB: '1', NOMAC_LIVE: 'cur open' });
    assert.equal(r.status, 0, r.stderr);
    assert.ok(!d.has('stale'));
    assert.ok(d.has('stale-leased'), 'a live lease beats age');
    assert.ok(!d.has('gone'), 'branch deleted or merged on origin');
    assert.ok(d.has('gone-just-now'), 'not before an hour of idleness: it may just not be pushed yet');
    assert.ok(d.has('open'));
    assert.ok(d.has('cur'));
    assert.match(r.stderr, /2 old workspace\(s\)/);
  });

  it('fails fast with a clear message when only the current workspace and leased ones are left', () => {
    const d = drive();
    d.ws('held', 40, 9);
    d.lease('held');
    d.ws('cur', 40, 0);
    const r = d.run('cur', { NOMAC_MIN_FREE_GB: '50', NOMAC_STALE_HOURS: '100000' });
    assert.equal(r.status, 75);
    assert.match(r.stderr, /nomac-disk: only 20\.0 GB free .*need 50 GB/);
    assert.ok(d.has('held', 'mac/.build/obj') && d.has('cur', 'mac/.build/obj'));
  });

  it('a folder that is not a staged workspace (no manifest, no mac/Package.swift) is never touched, whatever its name', () => {
    const d = drive();
    d.ws('a', 30, 50);
    const other = path.join(path.dirname(d.ws('b', 1)), 'otherrepo-x');
    fs.mkdirSync(other);
    fs.writeFileSync(path.join(other, 'f'), Buffer.alloc(60 * 1024 * 1024));
    const r = d.run('cur', { NOMAC_MIN_FREE_GB: '90' });
    assert.ok(!d.has('a'));
    assert.ok(fs.existsSync(path.join(other, 'f')));
    assert.equal(r.status, 75);
  });
});

describe('nomac-run.sh frees the drive before it syncs', () => {
  it('runs nomac-disk on the Mac with the Session key, and stops (releasing the lease) when there is no room', () => {
    const w = world();
    const a = w.box('fix/disk');
    const ok = a.run(['echo hi']);
    assert.equal(ok.status, 0, ok.stderr);
    const exec = w.log().findIndex((l) => l.includes(' exec') && !l.includes('acquire'));
    assert.ok(exec >= 0);
    // A drive that is always full: df says 0 free.
    const bin = path.join(w.root, 'bin');
    fs.writeFileSync(path.join(bin, 'df'), '#!/bin/bash\necho H; echo "fake 1000000 1000000 0 100% /"\n', { mode: 0o755 });
    const r = a.run(['--done', 'echo should-not-run > nomac-out/x']);
    assert.equal(r.status, 75, r.stderr);
    assert.match(r.stderr, /nomac-disk: only 0\.0 GB free/);
    assert.match(r.stderr, /stopping/);
    assert.ok(!fs.existsSync(path.join(a.repo, 'nomac-out', 'x')));
    assert.match(r.stderr, /last lease released/);
  });
  it('forwards the caller\'s NOMAC_MIN_FREE_GB / NOMAC_MIN_FREE_PCT / NOMAC_STALE_HOURS to the check on the Mac', () => {
    const w = world();
    const a = w.box('fix/over');
    // 3 of 100 "GB" free: under the 4 GB / 10% defaults.
    const bin = path.join(w.root, 'bin');
    fs.writeFileSync(path.join(bin, 'df'), '#!/bin/bash\necho H; echo "fake 104857600 101711872 3145728 97% /"\n', { mode: 0o755 });
    const blocked = a.run(['echo hi']);
    assert.equal(blocked.status, 75, blocked.stderr);
    assert.match(blocked.stderr, /only 3\.0 GB free .*need 4 GB/);
    const lowered = a.run(['echo hi'], { NOMAC_MIN_FREE_GB: '2', NOMAC_MIN_FREE_PCT: '2' });
    assert.equal(lowered.status, 0, lowered.stderr);
    // The case that blocked a Session: 13.4 of 19.8 GB free passes with the defaults.
    fs.writeFileSync(path.join(bin, 'df'), '#!/bin/bash\necho H; echo "fake 20761805 6710887 14050918 33% /"\n', { mode: 0o755 });
    const small = a.run(['echo hi']);
    assert.equal(small.status, 0, small.stderr);
    // Junk is refused locally, before anything reaches the Mac's shell.
    const junk = a.run(['echo hi'], { NOMAC_MIN_FREE_GB: "1'; touch pwned; '" });
    assert.equal(junk.status, 64);
    assert.match(junk.stderr, /NOMAC_MIN_FREE_GB must be a whole number/);
  });
});
