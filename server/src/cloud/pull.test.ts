import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { EventEmitter } from 'node:events';
import { createHash, randomBytes } from 'node:crypto';
import fs from 'node:fs';
import http from 'node:http';
import type { AddressInfo } from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { after, before, describe, it } from 'node:test';
import express from 'express';

/**
 * File pull (#189): the manifest and read scripts' protocol, the caps (checked from the manifest before any bytes move,
 * and again on what arrives), the path rules (no `..`, nothing outside the box home or checkout, no symlink escape),
 * chunked reads, and the two handlers: `publish_artifact` from a box published through the real artifacts route as a
 * cloud mirror pane, and `report_to_workspace` media pulled into the core's media store.
 *
 * The fake box is a real temp folder. Its exec handler decodes the exact script `pull.ts` built (the base64 path, the
 * cwd, the file limit, each `rd` slice) and answers it the way the bash in the box does, with Node's fs standing in for
 * `realpath`/`stat`/`find`, so what is tested is the protocol the real box speaks.
 */
const tmp = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'shephrd-pull-')));
process.env.SHEPHRD_DATA_DIR = path.join(tmp, 'data');
// The staging folder is under the temp dir: turn the temp roots off so only the cloud pull root can allow it.
process.env.SHEPHRD_ARTIFACT_TMP_ROOTS = '';
const pull = await import('./pull.ts');
const { CLOUD_CALLS, NOT_YET, httpLoopback, runCall } = await import('./calls.ts');
const { FakeProvider } = await import('./provider.ts');
const { artifactRouter } = await import('../artifacts/routes.ts');
const store = await import('../artifacts/store.ts');
const { readMedia, mediaUrl, servablePath } = await import('../media/media.ts');

after(() => fs.rmSync(tmp, { recursive: true, force: true }));

const home = path.join(tmp, 'box-home');
const outside = path.join(tmp, 'mac-secret');
const put = (rel: string, data: string | Buffer, root = home) => {
  const full = path.join(root, rel);
  fs.mkdirSync(path.dirname(full), { recursive: true });
  fs.writeFileSync(full, data);
  return full;
};
const unb64 = (s: string) => Buffer.from(s, 'base64').toString('utf8');
const b64 = (s: string | Buffer) => Buffer.from(s).toString('base64');
const inside = (p: string) => p.startsWith(`${home}/`);
const sha = (b: Buffer) => createHash('sha256').update(b).digest('hex');

/** A fake box whose exec answers pull scripts from `home`. `reads` counts read execs. */
function box() {
  const p = new FakeProvider();
  const stats = { manifests: 0, reads: 0 };
  p.handlers.push({
    match: 'SHEPHRD_PULL_FILE',
    reply: (_id, script) => {
      stats.manifests++;
      const raw = unb64(/raw=\$\(printf %s '([^']*)'/.exec(script)![1]!);
      const cwdRaw = unb64(/cwd=\$\(printf %s '([^']*)'/.exec(script)![1]!);
      const limit = Number(/-gt (\d+) \]/.exec(script)![1]);
      const cwd = cwdRaw && fs.existsSync(cwdRaw) ? cwdRaw : home;
      const abs = raw.startsWith('/') ? raw : raw === '~' ? home : raw.startsWith('~/') ? path.join(home, raw.slice(2)) : path.join(cwd, raw);
      let real: string;
      try {
        real = fs.realpathSync(abs);
      } catch {
        return { code: 0, stdout: 'SHEPHRD_PULL_ERR no such file\n', stderr: '' };
      }
      if (!inside(real)) return { code: 0, stdout: 'SHEPHRD_PULL_ERR outside the box home and checkout\n', stderr: '' };
      const st = fs.statSync(real);
      if (st.isFile()) return { code: 0, stdout: `SHEPHRD_PULL_FILE ${st.size} ${b64(real)}\n`, stderr: '' };
      const lines = [`SHEPHRD_PULL_DIR ${b64(real)}`];
      const visit = (dir: string) => {
        for (const e of fs.readdirSync(dir, { withFileTypes: true })) {
          if (e.name.startsWith('.') || e.name === 'node_modules') continue;
          const full = path.join(dir, e.name);
          if (e.isDirectory()) visit(full);
          else if (e.isFile() && lines.length <= limit) lines.push(`F ${fs.statSync(full).size} ${b64(path.relative(real, full))}`);
        }
      };
      visit(real);
      return { code: 0, stdout: `${lines.join('\n')}\n`, stderr: '' };
    },
  });
  p.handlers.push({
    match: 'SHEPHRD_PULL_SUMS_OK',
    reply: (_id, script) => {
      const out: string[] = [];
      for (const m of script.matchAll(/^sm '([^']*)'$/gm)) {
        const f = unb64(m[1]!);
        if (!fs.existsSync(f) || !inside(f)) out.push('SHEPHRD_PULL_ERR');
        else out.push(`S ${sha(fs.readFileSync(f))} ${fs.statSync(f).size}`);
      }
      return { code: 0, stdout: `${out.join('\n')}\nSHEPHRD_PULL_SUMS_OK\n`, stderr: '' };
    },
  });
  p.handlers.push({
    match: 'SHEPHRD_PULL_OK',
    reply: (_id, script) => {
      stats.reads++;
      const out: string[] = [];
      for (const m of script.matchAll(/^rd '([^']*)' (\d+) (\d+)$/gm)) {
        const f = unb64(m[1]!);
        let r: string;
        try {
          r = fs.realpathSync(f);
        } catch {
          out.push('SHEPHRD_PULL_ERR');
          continue;
        }
        if (r !== f || !fs.statSync(r).isFile() || !inside(r)) {
          out.push('SHEPHRD_PULL_ERR');
          continue;
        }
        const buf = fs.readFileSync(r);
        out.push(buf.subarray(Number(m[2]), Number(m[2]) + Number(m[3])).toString('base64'));
      }
      return { code: 0, stdout: `${out.join('\n')}\nSHEPHRD_PULL_OK\n`, stderr: '' };
    },
  });
  p.boxes.set('box-1', { id: 'box-1', name: 'b', state: 'running', meta: {} });
  return { p, stats };
}

describe('pull scripts', () => {
  it('refuses .. and control characters before any script is built', () => {
    assert.throws(() => pull.checkRawPath('../etc/passwd'), /no "\.\."/);
    assert.throws(() => pull.checkRawPath('a/../../b'), /no "\.\."/);
    assert.throws(() => pull.checkRawPath('a\nb'), /control/);
    assert.throws(() => pull.checkRawPath(''), /required/);
    assert.equal(pull.checkCwd('relative'), null);
    assert.equal(pull.checkCwd('/data/work/../x'), null);
    assert.equal(pull.checkCwd('/data/work/repo'), '/data/work/repo');
  });

  it('never puts the path in the script as text: it travels base64', () => {
    const s = pull.manifestScript("it's; rm -rf ~ $(x)/page.html", '/data/work/repo', 200);
    assert.ok(!s.includes('rm -rf ~'), 'the raw path is not spliced into the shell');
    assert.match(s, /realpath -e/);
    assert.match(s, /for root in "\$home" "\$work" '\/tmp' '\/data\/tmp' '\/data\/workspace' "\$\{TMPDIR:-\/tmp\}"/);
    const r = pull.readScript([{ file: "/home/u/it's.png", offset: 0, length: 10 }]);
    assert.ok(!r.includes("it's.png"));
    assert.match(r, /\[ "\$r" = "\$f" \]/, 'the read re-checks the realpath against the manifest path');
  });

  it('keeps box-listed names that would leave a folder out', () => {
    for (const bad of ['../x', '/abs', 'a/../b', '.env', 'a/.git/config', 'node_modules/x', 'a\\b', '']) assert.equal(pull.safeRel(bad), null, bad);
    assert.equal(pull.safeRel('img/chart.png'), 'img/chart.png');
    const m = pull.parseManifest(`SHEPHRD_PULL_DIR ${b64('/data/work/site')}\nF 3 ${b64('index.html')}\nF 1 ${b64('../escape')}\n`);
    assert.equal(m.kind, 'dir');
    assert.deepEqual(m.kind === 'dir' && m.files, [{ rel: 'index.html', size: 3 }]);
    assert.equal(m.kind === 'dir' && m.unsafe, 1);
    assert.throws(() => pull.parseManifest('SHEPHRD_PULL_ERR outside the box home and checkout\n'), /outside/);
    assert.throws(() => pull.parseManifest('garbage'), /did not answer/);
  });
});

describe('pullPath', () => {
  it('pulls a file relative to the box cwd', async () => {
    const { p } = box();
    put('repo/out/page.html', '<h1>hi</h1>');
    const got = await pull.pullPath(p, 'box-1', 'out/page.html', { cwd: path.join(home, 'repo'), maxBytes: 1000, maxFiles: 10 });
    assert.equal(got.kind, 'file');
    assert.equal(got.kind === 'file' && got.bytes.toString(), '<h1>hi</h1>');
    assert.equal(got.name, 'page.html');
  });

  it('pulls a folder without dotfiles, node_modules or symlinks', async () => {
    const { p } = box();
    put('site/index.html', '<img src="img/a.png">');
    put('site/img/a.png', Buffer.from([0x89, 0x50, 0x4e, 0x47, 1, 2, 3]));
    put('site/.env', 'SECRET=1');
    put('site/node_modules/x.js', 'x');
    put('secret.txt', 'nope', outside);
    fs.symlinkSync(path.join(outside, 'secret.txt'), path.join(home, 'site/leak.txt'));
    const got = await pull.pullPath(p, 'box-1', '~/site', { maxBytes: 1000, maxFiles: 10 });
    assert.equal(got.kind, 'dir');
    if (got.kind !== 'dir') return;
    assert.deepEqual(got.files.map((f) => f.rel).sort(), ['img/a.png', 'index.html']);
    assert.deepEqual([...got.files.find((f) => f.rel === 'img/a.png')!.bytes], [0x89, 0x50, 0x4e, 0x47, 1, 2, 3]);
  });

  it('refuses a path that resolves outside the box home (symlink escape) and a missing one', async () => {
    const { p, stats } = box();
    fs.symlinkSync(outside, path.join(home, 'escape'));
    await assert.rejects(pull.pullPath(p, 'box-1', '~/escape/secret.txt', { maxBytes: 1000, maxFiles: 10 }), /outside the box home/);
    await assert.rejects(pull.pullPath(p, 'box-1', path.join(outside, 'secret.txt'), { maxBytes: 1000, maxFiles: 10 }), /outside the box home/);
    await assert.rejects(pull.pullPath(p, 'box-1', '~/nope.html', { maxBytes: 1000, maxFiles: 10 }), /no such file/);
    assert.equal(stats.reads, 0, 'no bytes are asked for');
  });

  it('refuses oversize from the manifest, before any bytes move', async () => {
    const { p, stats } = box();
    put('big.mp4', Buffer.alloc(2048));
    put('bigsite/index.html', Buffer.alloc(600));
    put('bigsite/b.js', Buffer.alloc(600));
    await assert.rejects(pull.pullPath(p, 'box-1', '~/big.mp4', { maxBytes: 1024, maxFiles: 0 }), /over the/);
    await assert.rejects(pull.pullPath(p, 'box-1', '~/bigsite', { maxBytes: 1024, maxFiles: 10 }), /over the/);
    await assert.rejects(pull.pullPath(p, 'box-1', '~/bigsite', { maxBytes: 9999, maxFiles: 1 }), /more than 1 files/);
    await assert.rejects(pull.pullPath(p, 'box-1', '~/bigsite', { maxBytes: 9999, maxFiles: 0 }), /a folder/);
    assert.equal(stats.reads, 0);
  });

  it('reads in bounded chunks and reassembles the bytes exactly', async () => {
    const { p, stats } = box();
    const bytes = Buffer.from(Array.from({ length: 1000 }, (_, i) => i % 251));
    put('chunky/index.html', bytes);
    put('chunky/b.bin', bytes.subarray(0, 300));
    put('chunky/empty.txt', '');
    const got = await pull.pullPath(p, 'box-1', '~/chunky', { maxBytes: 5000, maxFiles: 10, chunk: 256 });
    assert.ok(stats.reads >= 6, `${stats.reads} read execs`);
    assert.ok(got.kind === 'dir');
    if (got.kind !== 'dir') return;
    assert.ok(got.files.find((f) => f.rel === 'index.html')!.bytes.equals(bytes));
    assert.ok(got.files.find((f) => f.rel === 'b.bin')!.bytes.equals(bytes.subarray(0, 300)));
    assert.equal(got.files.find((f) => f.rel === 'empty.txt')!.bytes.length, 0);
    for (const c of p.calls.filter((x) => x.op === 'exec' && String(x.args[1]).includes('SHEPHRD_PULL_OK'))) {
      const asked = [...String(c.args[1]).matchAll(/^rd '[^']*' \d+ (\d+)$/gm)].reduce((n, m) => n + Number(m[1]), 0);
      assert.ok(asked <= 256, `one exec asked for ${asked} bytes`);
    }
  });

  /** A provider whose exec stdout is cut at `cap` characters with `truncated: true`, like `instabox exec --json` (1 MiB). */
  const capped = (p: InstanceType<typeof FakeProvider>, cap: number, stats = { cut: 0, execs: 0 }) => {
    const exec = p.exec.bind(p);
    p.exec = async (id: string, script: string) => {
      stats.execs++;
      const r = await exec(id, script);
      if (r.stdout.length <= cap) return r;
      stats.cut++;
      return { ...r, stdout: r.stdout.slice(0, cap), truncated: true };
    };
    return stats;
  };
  const MIB = 1048576;

  for (const mbs of [3, 10]) {
    it(`pulls a ${mbs} MB file intact through a 1 MiB stdout cap`, async () => {
      const { p } = box();
      const bytes = randomBytes(mbs * MIB);
      put(`big${mbs}/page.html`, bytes);
      const stats = capped(p, MIB);
      const got = await pull.pullPath(p, 'box-1', `~/big${mbs}/page.html`, { maxBytes: pull.PULL_ARTIFACT_MAX_BYTES, maxFiles: 1 });
      assert.ok(got.kind === 'file' && got.bytes.equals(bytes));
      assert.equal(stats.cut, 0, 'no chunk exceeds the cap');
      assert.ok(stats.execs >= mbs * 2, `${stats.execs} execs`);
    });
  }

  it('with the old 4 MiB chunk a 3 MB file would be cut (the bug), and says so instead of "incompletely"', async () => {
    const { p } = box();
    put('bug/page.html', randomBytes(3 * MIB));
    capped(p, MIB);
    await assert.rejects(pull.pullPath(p, 'box-1', '~/bug/page.html', { maxBytes: pull.PULL_ARTIFACT_MAX_BYTES, maxFiles: 1, chunk: 4 * MIB }), /chunk 1\/1 of .*page\.html at byte 0 was cut off twice: the box's exec output was cut off/);
  });

  it('retries a cut chunk once, then succeeds', async () => {
    const { p } = box();
    const bytes = randomBytes(600 * 1024);
    put('flaky.bin', bytes);
    let cut = false;
    const exec = p.exec.bind(p);
    p.exec = async (id: string, script: string) => {
      const r = await exec(id, script);
      if (!cut && script.includes('SHEPHRD_PULL_OK')) {
        cut = true;
        return { ...r, stdout: r.stdout.slice(0, 1000), truncated: true };
      }
      return r;
    };
    const got = await pull.pullPath(p, 'box-1', '~/flaky.bin', { maxBytes: pull.PULL_ARTIFACT_MAX_BYTES, maxFiles: 1 });
    assert.ok(got.kind === 'file' && got.bytes.equals(bytes));
    assert.ok(cut);
  });

  it('a read missing its OK marker is retried once, then fails with the counts', async () => {
    const { p } = box();
    put('short.bin', randomBytes(2000));
    p.handlers.unshift({ match: 'SHEPHRD_PULL_OK', reply: () => ({ code: 0, stdout: 'AAAA', stderr: '' }) });
    await assert.rejects(pull.pullPath(p, 'box-1', '~/short.bin', { maxBytes: 5000, maxFiles: 1 }), /chunk 1\/1 of .*short\.bin at byte 0 was cut off twice: .*incompletely \(got 4 base64 characters, 0 of 1 slices, for 2000 bytes asked\)/);
  });

  it('a checksum mismatch names the file', async () => {
    const { p } = box();
    put('sum.bin', Buffer.from('aaaa'));
    p.handlers.unshift({ match: 'SHEPHRD_PULL_OK', reply: () => ({ code: 0, stdout: `${b64('aaab')}\nSHEPHRD_PULL_OK\n`, stderr: '' }) });
    await assert.rejects(pull.pullPath(p, 'box-1', '~/sum.bin', { maxBytes: 5000, maxFiles: 1 }), /sum\.bin: checksum mismatch/);
  });

  it('refuses over the limit with the size and the limit (one decimal under 10 MB)', async () => {
    const { p } = box();
    put('toobig.html', randomBytes(2.6 * MIB));
    await assert.rejects(pull.pullPath(p, 'box-1', '~/toobig.html', { maxBytes: 2 * MIB, maxFiles: 1 }), /2\.6 MB \(\d+ bytes\), over the 2 MB/);
  });

  it('refuses a file that changed between the manifest and the read', async () => {
    const { p } = box();
    put('grow.html', 'short');
    p.handlers.unshift({
      match: 'SHEPHRD_PULL_OK',
      reply: () => ({ code: 0, stdout: `${b64('much longer now')}\nSHEPHRD_PULL_OK\n`, stderr: '' }),
    });
    await assert.rejects(pull.pullPath(p, 'box-1', '~/grow.html', { maxBytes: 1000, maxFiles: 1 }), /changed size/);
    p.handlers.shift();
    p.handlers.unshift({ match: 'SHEPHRD_PULL_OK', reply: () => ({ code: 0, stdout: 'SHEPHRD_PULL_ERR\nSHEPHRD_PULL_OK\n', stderr: '' }) });
    await assert.rejects(pull.pullPath(p, 'box-1', '~/grow.html', { maxBytes: 1000, maxFiles: 1 }), /changed or became unreadable/);
  });
});

/** The real artifacts route, behind a stand-in Fleet whose Project pane `w1:p2` is a cloud Session's mirror pane. */
describe('publish_artifact from a box', () => {
  const projectTab = { id: 'w1:t2', name: 'Cloud plan', level: 'project', agents: [{ paneId: 'w1:p2' }], spawned: [], session: { path: '/data/work/repo', cloud: { box: 'box-1', provider: 'instabox' } } };
  const localTab = { id: 'w1:t3', name: 'Local', level: 'project', agents: [{ paneId: 'w1:p3' }], spawned: [], session: { path: path.join(tmp, 'local-wt') } };
  const workspaces = [{ id: 'w1', root: path.join(tmp, 'root'), orchestrators: [projectTab, localTab] }];
  const fleet = Object.assign(new EventEmitter(), {
    state: { workspaces },
    herdrAgent: () => undefined,
    orchestratorOf: (pane: string) => workspaces.flatMap((w) => w.orchestrators).find((o) => o.agents.some((a) => a.paneId === pane)),
    workspaceOf: () => workspaces[0],
  });
  let server: http.Server;
  let port = 0;
  before(async () => {
    const app = express();
    app.use('/api/mcp/artifacts', express.json({ limit: '26mb' }));
    app.use('/api', artifactRouter(fleet as never));
    server = http.createServer(app);
    await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
    port = (server.address() as AddressInfo).port;
  });
  after(() => server.close());

  const call = async (args: Record<string, unknown>, p = box().p, paneId = 'w1:p2') =>
    runCall({ id: `c-${Math.random().toString(36).slice(2, 10)}`, v: 1, ts: Date.now(), kind: 'call', tool: 'publish_artifact', args } as never, { paneId, boxId: 'box-1', provider: p, loopback: httpLoopback(() => port) });

  it('is enabled: has a handler and is no longer NOT_YET', () => {
    assert.ok(CLOUD_CALLS.publish_artifact?.handler);
    assert.ok(!NOT_YET.has('publish_artifact'));
  });

  it('pulls a folder, publishes it as the mirror pane, and serves its files; republish by id works', async () => {
    put('repo/report/index.html', '<!doctype html><html><head><title>Box</title></head><body><h1>From the box</h1><img src="img/dot.png"></body></html>');
    put('repo/report/img/dot.png', Buffer.from([0x89, 0x50, 0x4e, 0x47]));
    const r = await call({ title: 'Box report', path: 'report', cwd: path.join(home, 'repo'), kind: 'report' });
    assert.equal(r.ok, true, r.error);
    const out = r.result as { id: string; owner: string };
    assert.match(out.id, /^art-[0-9a-f]{12}$/);
    const a = store.getArtifact(out.id)!;
    assert.equal(a.orchestratorId, 'w1:t2');
    assert.equal(a.files, 2);
    assert.match(fs.readFileSync(store.artifactFile(a, '')!, 'utf8'), /From the box/);
    assert.deepEqual([...fs.readFileSync(store.artifactFile(a, 'img/dot.png')!)], [0x89, 0x50, 0x4e, 0x47]);
    assert.deepEqual(fs.readdirSync(pull.cloudPullDir(process.env.SHEPHRD_DATA_DIR!)), [], 'the staging folder is removed');

    put('repo/report/index.html', '<!doctype html><html><body><h1>Version two</h1></body></html>');
    const again = await call({ title: 'Box report', path: 'report', cwd: path.join(home, 'repo'), id: out.id });
    assert.equal(again.ok, true, again.error);
    assert.equal((again.result as { id: string }).id, out.id);
    assert.equal(store.getArtifact(out.id)!.version, 2);
    assert.match(fs.readFileSync(store.artifactFile(store.getArtifact(out.id)!, '')!, 'utf8'), /Version two/);
  });

  it('pulls a single Markdown file and renders it; content passes straight through', async () => {
    put('repo/plan.md', '# Plan\n\nShip it.');
    const r = await call({ title: 'Plan', path: 'plan.md', cwd: path.join(home, 'repo') });
    assert.equal(r.ok, true, r.error);
    const a = store.getArtifact((r.result as { id: string }).id)!;
    assert.equal(a.format, 'markdown');
    const p = box().p;
    const c = await call({ title: 'Inline', content: '<!doctype html><p>inline</p>' }, p);
    assert.equal(c.ok, true, c.error);
    assert.equal(p.calls.filter((x) => x.op === 'exec').length, 0, 'content never touches the box');
  });

  it('refuses a path escape, oversize, both path and content, and never reads the box path on the Mac', async () => {
    put('report.html', '<h1>Mac file at the same path</h1>', outside);
    const esc = await call({ title: 'x', path: path.join(outside, 'report.html') });
    assert.equal(esc.ok, false);
    assert.equal(esc.status, 422);
    assert.match(esc.error!, /outside the box home/);
    const dots = await call({ title: 'x', path: '../../etc/passwd' });
    assert.equal(dots.ok, false);
    assert.match(dots.error!, /no "\.\."/);
    put('huge/index.html', Buffer.alloc(pull.PULL_ARTIFACT_MAX_BYTES + 1));
    const big = await call({ title: 'x', path: '~/huge' });
    assert.equal(big.ok, false);
    assert.match(big.error!, /over the 16 MB/);
    const both = await call({ title: 'x', path: 'a.html', content: 'y' });
    assert.equal(both.status, 400);
  });

  it('keeps the pull folder a cloud-only root: a local pane cannot publish from it', async () => {
    const dir = pull.cloudPullDir(process.env.SHEPHRD_DATA_DIR!);
    put('stolen/index.html', '<p>x</p>', dir);
    const res = await httpLoopback(() => port)({ method: 'POST', route: '/api/mcp/artifacts', paneId: 'w1:p3', body: { title: 'x', path: path.join(dir, 'stolen') } });
    assert.equal(res.status, 403);
    fs.rmSync(path.join(dir, 'stolen'), { recursive: true, force: true });
  });
});

describe('the box scratch dirs', () => {
  // The manifest script run by a real shell, since the roots are shell logic.
  const manifest = (file: string, env: Record<string, string> = {}) => {
    const r = spawnSync('bash', [], { input: pull.manifestScript(file, null, 1), env: { ...process.env, ...env }, encoding: 'utf8' });
    return r.stdout.trim();
  };

  it('pulls from /tmp and $TMPDIR (a Session\'s /tmp/proof), still refuses everywhere else', () => {
    const dir = fs.mkdtempSync(path.join('/tmp', 'shephrd-proof-'));
    const elsewhere = fs.mkdtempSync(path.join('/var/tmp', 'shephrd-elsewhere-'));
    try {
      fs.writeFileSync(path.join(dir, 'a.png'), 'x');
      fs.writeFileSync(path.join(elsewhere, 'b.png'), 'x');
      assert.match(manifest(path.join(dir, 'a.png')), /^SHEPHRD_PULL_FILE 1 /);
      assert.match(manifest(path.join(elsewhere, 'b.png')), /^SHEPHRD_PULL_ERR outside/, 'a random folder is still outside');
      assert.match(manifest(path.join(elsewhere, 'b.png'), { TMPDIR: elsewhere }), /^SHEPHRD_PULL_FILE 1 /, 'the box\'s own $TMPDIR counts');
      fs.symlinkSync('/etc/hostname', path.join(dir, 'link.png'));
      assert.match(manifest(path.join(dir, 'link.png')), /^SHEPHRD_PULL_ERR outside/, 'a symlink out of /tmp is judged by its real path');
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
      fs.rmSync(elsewhere, { recursive: true, force: true });
    }
  });
});

describe('report_to_workspace media from a box', () => {
  const dataDir = process.env.SHEPHRD_DATA_DIR!;
  const run = async (args: Record<string, unknown>, p = box().p) => {
    const posts: { route: string; body: Record<string, unknown> | undefined }[] = [];
    const loopback = async (req: { route: string; body?: Record<string, unknown> }) => {
      posts.push({ route: req.route, body: req.body });
      return { status: 200, body: { ok: true, delivered: 'workspace agent' } };
    };
    const reply = await runCall({ id: 'r1', v: 1, ts: Date.now(), kind: 'call', tool: 'report_to_workspace', args } as never, { paneId: 'w1:p2', boxId: 'box-1', provider: p, loopback: loopback as never });
    return { reply, posts, p };
  };

  it('without media paths: one POST with the same body, no exec', async () => {
    const args = { status: 'progress', summary: 'halfway', media: [{ url: 'https://example.com/a.png' }] };
    const { reply, posts, p } = await run(args);
    assert.equal(reply.ok, true);
    assert.equal(posts.length, 1);
    assert.equal(posts[0]!.route, '/api/mcp/report');
    assert.deepEqual(posts[0]!.body, args);
    assert.equal(p.calls.filter((x) => x.op === 'exec').length, 0);
    const plain = await run({ status: 'started', summary: 's' });
    assert.deepEqual(plain.posts[0]!.body, { status: 'started', summary: 's' });
  });

  it('pulls each media path into the core media store and reports core-side paths', async () => {
    const png = Buffer.concat([Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]), Buffer.alloc(64, 7)]);
    put('repo/shots/after.png', png);
    const { reply, posts } = await run({ status: 'pr-opened', summary: 'PR', cwd: path.join(home, 'repo'), media: ['shots/after.png', { path: '~/repo/shots/after.png', caption: 'After' }] });
    assert.equal(reply.ok, true, reply.error);
    const body = posts[0]!.body!;
    assert.equal(body.cwd, undefined, 'the box cwd never reaches the Mac route');
    const media = body.media as { path: string; caption?: string }[];
    assert.equal(media.length, 2);
    for (const m of media) {
      assert.ok(m.path.startsWith(path.join(dataDir, 'media')), m.path);
      assert.ok(fs.readFileSync(m.path).equals(png));
    }
    assert.equal(media[1]!.caption, 'After');
    // The report route's own reader accepts the stored path with no checkout roots at all.
    const read = readMedia(body.media, undefined, [], dataDir);
    assert.deepEqual(read.skipped, []);
    assert.equal(read.media[0]!.url, mediaUrl(media[0]!.path));
    // The box goes away: the report's copy is in the data dir and still served.
    fs.rmSync(path.join(home, 'repo'), { recursive: true, force: true });
    assert.ok(servablePath(media[0]!.path, dataDir), 'a copy made at report time outlives the box file');
    assert.ok(fs.readFileSync(media[0]!.path).equals(png));
  });

  it('a file the box could not give up becomes a "not kept" tile, not a silent gap', async () => {
    const { posts } = await run({ status: 'done', summary: 'd', cwd: path.join(home, 'repo'), media: ['/tmp/gone-already/shot.png'] });
    const read = readMedia(posts[0]!.body!.media, undefined, [], dataDir);
    assert.equal(read.media.length, 1);
    assert.deepEqual([read.media[0]!.kind, read.media[0]!.source, read.media[0]!.unavailable], ['image', 'report', 'Image not kept: no such file']);
    assert.equal(servablePath(decodeURIComponent(read.media[0]!.url.split('path=')[1]!), dataDir), null, 'nothing is served at that URL');
  });

  it('skips oversize, bad type and path escape by name, and delivers the rest', async () => {
    put('repo/ok.webp', Buffer.from('RIFF....WEBP'));
    put('repo/notes.txt', 'hi');
    put('repo/fake.png', 'x');
    fs.truncateSync(path.join(home, 'repo/fake.png'), pull.PULL_MEDIA_MAX_BYTES + 1);
    put('shot.png', 'mac', outside);
    const { reply, posts } = await run({
      status: 'done',
      summary: 'd',
      cwd: path.join(home, 'repo'),
      media: ['ok.webp', 'notes.txt', 'fake.png', path.join(outside, 'shot.png'), '../../x.png', { url: 'https://example.com/b.png' }],
    });
    assert.equal(reply.ok, true, reply.error);
    const media = posts[0]!.body!.media as Record<string, string>[];
    assert.equal(media.length, 5, 'ok.webp, a "not kept" placeholder for each refused image, and the url');
    assert.ok(media[0]!.path!.startsWith(path.join(dataDir, 'media')));
    assert.deepEqual(
      media.slice(1, 4).map((x) => [x.name, x.path ?? null, !!x.unsaved]),
      [['fake.png', null, true], ['shot.png', null, true], ['x.png', null, true]],
    );
    assert.equal(media[4]!.url, 'https://example.com/b.png');
    assert.ok(!JSON.stringify(media).includes(outside), 'a refused box path never goes to the Mac route, not even in a placeholder');
    const skipped = (reply.result as { mediaSkipped: string[] }).mediaSkipped;
    assert.equal(skipped.length, 4);
    assert.match(skipped[0]!, /notes\.txt: not an image or video/);
    assert.match(skipped[1]!, /fake\.png: .*over the 50 MB/);
    assert.match(skipped[2]!, /outside the box home/);
    assert.match(skipped[3]!, /no "\.\."/);
  });
});

/** Independent test hop for #612: a fake exec with the real instabox cap (1,048,576 bytes, truncated:true beyond). */
describe('pullPath #612 verification', () => {
  const MIB = 1048576;
  const CAP = MIB;
  const LIM = 10 * MIB;
  const opts = { maxBytes: LIM, maxFiles: 1 };
  const wrap = (p: InstanceType<typeof FakeProvider>, hook?: (n: number, script: string) => boolean) => {
    const exec = p.exec.bind(p);
    const st = { reads: 0, maxOut: 0, maxRaw: 0, cutAt: [] as number[] };
    p.exec = async (id: string, script: string) => {
      const r = await exec(id, script);
      const isRead = script.includes('SHEPHRD_PULL_OK') && script.includes('rd()');
      if (isRead) st.reads++;
      st.maxOut = Math.max(st.maxOut, Buffer.byteLength(r.stdout));
      if (isRead && hook?.(st.reads, script)) { st.cutAt.push(st.reads); return { ...r, stdout: r.stdout.slice(0, 5000), truncated: true }; }
      if (Buffer.byteLength(r.stdout) > CAP) return { ...r, stdout: Buffer.from(r.stdout).subarray(0, CAP).toString(), truncated: true };
      return r;
    };
    return st;
  };
  for (const [name, size] of [['2.6 MB', Math.round(2.6 * MIB)], ['9.9 MB', Math.round(9.9 * MIB)], ['exactly 10 MB', LIM]] as const) {
    it(`${name} is byte-identical`, async () => {
      const { p } = box();
      const bytes = randomBytes(size);
      put(`v/${size}.bin`, bytes);
      const st = wrap(p);
      const got = await pull.pullPath(p, 'box-1', `~/v/${size}.bin`, opts);
      assert.ok(got.kind === 'file');
      assert.equal(sha(got.bytes), sha(bytes));
      console.log(`EVIDENCE ${name}: reads=${st.reads} maxStdoutBytes=${st.maxOut} sha=${sha(bytes).slice(0, 16)}`);
      assert.ok(st.maxOut < CAP);
    });
  }
  it('10 MB + 1 refused with size and limit, before any read', async () => {
    const { p } = box();
    put('v/over.bin', randomBytes(LIM + 1));
    const st = wrap(p);
    await assert.rejects(pull.pullPath(p, 'box-1', '~/v/over.bin', opts), (e: Error) => { console.log(`EVIDENCE over-limit message: ${e.message}`); return /10\.0 MB \(10485761 bytes\), over the 10 MB a cloud/.test(e.message); });
    assert.equal(st.reads, 0);
  });
  it('chunk #3 cut once recovers', async () => {
    const { p } = box();
    const bytes = randomBytes(3 * MIB);
    put('v/c1.bin', bytes);
    const st = wrap(p, (n) => n === 3);
    const got = await pull.pullPath(p, 'box-1', '~/v/c1.bin', opts);
    assert.ok(got.kind === 'file' && got.bytes.equals(bytes));
    assert.deepEqual(st.cutAt, [3]);
  });
  it('chunk #3 cut twice fails clearly, nothing left on disk', async () => {
    const { p } = box();
    put('v/c2.bin', randomBytes(3 * MIB));
    wrap(p, (n) => n === 3 || n === 4);
    const before = fs.readdirSync(tmp).sort().join();
    await assert.rejects(pull.pullPath(p, 'box-1', '~/v/c2.bin', opts), (e: Error) => { console.log(`EVIDENCE double-cut message: ${e.message}`); return /cut off/.test(e.message); });
    assert.equal(fs.readdirSync(tmp).sort().join(), before);
  });
  it('framing: 512 KiB chunk -> base64 line + marker + newline under 1 MiB', () => {
    const s = [{ file: '/x', offset: 0, length: 512 * 1024 }];
    const line = Buffer.alloc(512 * 1024, 255).toString('base64');
    const out = `${line}\nSHEPHRD_PULL_OK\n`;
    console.log(`EVIDENCE framing: b64=${line.length} total=${out.length} cap=${CAP}`);
    assert.ok(out.length < CAP);
    assert.equal(pull.parseRead(out, s)[0]!.length, 512 * 1024);
  });
});
