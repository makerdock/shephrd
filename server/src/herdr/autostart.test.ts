import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { HerdrAutostart, childEnv, herdrServerCommand, probeHerdr, spawnDetached, type HerdrProbe } from './autostart.ts';

// Runs under `npm test`. Never touches the user's herdr: every socket lives in a fresh temp dir, and the "herdr" that
// gets started is a fake (a node script serving `ping` on `HERDR_SOCKET_PATH`, which removes a stale socket file the
// way herdr does).

// Short base: a unix socket path must fit in 104 bytes.
const dir = fs.mkdtempSync(path.join(os.tmpdir().length > 60 ? '/tmp' : os.tmpdir(), 'shx-'));
const pids: number[] = [];
after(() => {
  for (const pid of pids) try { process.kill(pid, 'SIGKILL'); } catch {}
  fs.rmSync(dir, { recursive: true, force: true });
});

let n = 0;
const sockPath = () => path.join(dir, `h${++n}.sock`);

const FAKE_HERDR = `#!/usr/bin/env node
const fs = require('node:fs');
const net = require('node:net');
const sock = process.env.HERDR_SOCKET_PATH;
try { fs.unlinkSync(sock); } catch {}
net.createServer((c) => {
  c.setEncoding('utf8');
  c.on('data', (d) => {
    const req = JSON.parse(d.split('\\n')[0]);
    c.write(JSON.stringify({ id: req.id, result: { type: 'pong', version: 'fake', protocol: 22 } }) + '\\n');
  });
}).listen(sock);
`;
const fakeBin = path.join(dir, 'fake-herdr.cjs');
fs.writeFileSync(fakeBin, FAKE_HERDR, { mode: 0o755 });

/** An in-process server on `p`: answers `ping` when `answer`, else accepts and stays silent. */
function serve(p: string, answer: boolean): Promise<net.Server> {
  const srv = net.createServer((c) => {
    if (!answer) return;
    c.setEncoding('utf8');
    c.on('data', (d: string) => {
      const req = JSON.parse(d.split('\n')[0]!);
      c.write(JSON.stringify({ id: req.id, result: { type: 'pong', version: 't', protocol: 22 } }) + '\n');
    });
  });
  return new Promise((r) => srv.listen(p, () => r(srv)));
}

/** A socket file whose server died without removing it (SIGKILL): what a crashed herdr leaves behind. */
async function staleSocket(p: string): Promise<void> {
  const child = spawn(process.execPath, ['-e', `require('net').createServer().listen(${JSON.stringify(p)}, () => console.log('up'))`], { stdio: ['ignore', 'pipe', 'ignore'] });
  await new Promise((r) => child.stdout!.once('data', r));
  child.kill('SIGKILL');
  await new Promise((r) => child.once('exit', r));
  assert.ok(fs.existsSync(p), 'stale socket file is left behind');
}

test('probeHerdr: live, absent, stale socket, unresponsive', async () => {
  const live = sockPath();
  const srv = await serve(live, true);
  assert.equal(await probeHerdr(live), 'live');
  srv.close();

  assert.equal(await probeHerdr(sockPath()), 'absent');

  const stale = sockPath();
  await staleSocket(stale);
  assert.equal(await probeHerdr(stale), 'absent');

  const silent = sockPath();
  const mute = await serve(silent, false);
  assert.equal(await probeHerdr(silent, 300), 'unresponsive');
  mute.close();
});

test('herdrServerCommand: default session, named session, custom socket', () => {
  const home = '/Users/u';
  assert.deepEqual(herdrServerCommand('/Users/u/.config/herdr/herdr.sock', home), { args: ['server'], env: {} });
  assert.deepEqual(herdrServerCommand('/Users/u/.config/herdr/sessions/qa/herdr.sock', home), { args: ['--session', 'qa', 'server'], env: {} });
  assert.deepEqual(herdrServerCommand('/tmp/x/h.sock', home), { args: ['server'], env: { HERDR_SOCKET_PATH: '/tmp/x/h.sock' } });
  // Not a session's socket: a deeper path, or another file in a session dir.
  assert.equal(herdrServerCommand('/Users/u/.config/herdr/sessions/qa/other.sock', home).env.HERDR_SOCKET_PATH, '/Users/u/.config/herdr/sessions/qa/other.sock');
});

test("childEnv drops the pane's HERDR_* and keeps the rest", () => {
  const env = childEnv({ PATH: '/bin', HERDR_PANE_ID: 'w1:p1', HERDR_SOCKET_PATH: '/a', HERDR_ENV: '1', HOME: '/h' }, { HERDR_SOCKET_PATH: '/b' });
  assert.deepEqual(env, { PATH: '/bin', HOME: '/h', HERDR_SOCKET_PATH: '/b' });
});

test('ensure: herdr already running → nothing is started', async () => {
  const p = sockPath();
  const srv = await serve(p, true);
  let starts = 0;
  const a = new HerdrAutostart({ socketPath: p, start: async () => (starts++, 1), log: () => {} });
  assert.equal(await a.ensure('startup'), 'live');
  assert.equal(starts, 0);
  assert.equal(a.status, null);
  srv.close();
});

test('ensure: no herdr → starts the (fake) herdr detached and waits until it answers', async () => {
  const p = sockPath();
  const lines: string[] = [];
  const statuses: unknown[] = [];
  const a = new HerdrAutostart({
    socketPath: p,
    bin: fakeBin,
    start: async (bin, cmd) => {
      const pid = await spawnDetached(bin, cmd, dir);
      pids.push(pid);
      return pid;
    },
    log: (l) => lines.push(l),
  });
  a.on('status', (s) => statuses.push(s?.state ?? null));
  assert.equal(await a.ensure('startup'), 'started');
  assert.equal(await probeHerdr(p), 'live');
  assert.deepEqual(statuses, ['starting', null]);
  assert.equal(lines.length, 1);
  assert.match(lines[0]!, /^\[herdr\] no herdr server answered on .*; started `.*fake-herdr\.cjs server` \(pid \d+, startup\)$/);
});

test('ensure: a stale socket file (dead herdr) → starts herdr, which replaces it', async () => {
  const p = sockPath();
  await staleSocket(p);
  const a = new HerdrAutostart({
    socketPath: p,
    bin: fakeBin,
    start: async (bin, cmd) => {
      const pid = await spawnDetached(bin, cmd, dir);
      pids.push(pid);
      return pid;
    },
    log: () => {},
  });
  assert.equal(await a.ensure('reconnect'), 'started');
  assert.equal(await probeHerdr(p), 'live');
});

test('ensure: a socket that accepts but never answers → never starts a second herdr', async () => {
  const p = sockPath();
  const mute = await serve(p, false);
  let starts = 0;
  const lines: string[] = [];
  const a = new HerdrAutostart({ socketPath: p, probe: (s) => probeHerdr(s, 200), start: async () => (starts++, 1), log: (l) => lines.push(l) });
  assert.equal(await a.ensure('startup'), 'skipped');
  assert.equal(await a.ensure('reconnect'), 'skipped');
  assert.equal(starts, 0);
  assert.equal(lines.length, 1, 'warns once');
  mute.close();
});

/** A clock that only moves when the autostart sleeps (or the test moves it). */
function fakeClock() {
  const clock = { t: 1_000_000, now: () => clock.t, sleep: async (ms: number) => void (clock.t += ms) };
  return clock;
}

test('ensure: rate-limited — one start per interval, never a tight loop; concurrent callers share one attempt', async () => {
  const clock = fakeClock();
  let starts = 0;
  const probe = async (): Promise<HerdrProbe> => 'absent';
  const a = new HerdrAutostart({ socketPath: '/nowhere.sock', probe, start: async () => (starts++, 42), now: clock.now, sleep: clock.sleep, waitMs: 12_000, minIntervalMs: 5 * 60_000, log: () => {} });

  const [r1, r2] = await Promise.all([a.ensure('startup'), a.ensure('reconnect')]);
  assert.deepEqual([r1, r2], ['failed', 'failed']);
  assert.equal(starts, 1);
  assert.equal(a.status?.state, 'failed');
  assert.match(a.status!.message!, /didn't answer within 12 s/);

  // The watcher retries every few seconds: each is only a probe until the interval has passed.
  for (let i = 0; i < 10; i++) {
    clock.t += 15_000;
    assert.equal(await a.ensure('reconnect'), 'skipped');
  }
  assert.equal(starts, 1);

  clock.t += 5 * 60_000;
  assert.equal(await a.ensure('reconnect'), 'failed');
  assert.equal(starts, 2);
});

test('ensure: herdr not installed → failed with a plain message, status cleared once herdr answers', async () => {
  let live = false;
  const a = new HerdrAutostart({
    socketPath: '/nowhere.sock',
    bin: 'herdr',
    probe: async () => (live ? 'live' : 'absent'),
    start: async () => {
      throw Object.assign(new Error('spawn herdr ENOENT'), { code: 'ENOENT' });
    },
    log: () => {},
  });
  assert.equal(await a.ensure('startup'), 'failed');
  assert.deepEqual([a.status?.state, a.status?.message], ['failed', "herdr isn't installed or isn't on PATH"]);
  live = true; // the user started herdr by hand
  assert.equal(await a.ensure('reconnect'), 'live');
  assert.equal(a.status, null);
});

test('ensure: off → never probes or starts', async () => {
  let probes = 0;
  const a = new HerdrAutostart({ socketPath: '/x.sock', enabled: false, probe: async () => (probes++, 'absent'), start: async () => 1 });
  assert.equal(await a.ensure('startup'), 'skipped');
  assert.equal(probes, 0);
});
