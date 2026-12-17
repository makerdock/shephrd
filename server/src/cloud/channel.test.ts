/**
 * The push channel with its real relay: `relayBootstrap()` run by a local `bash -s` against a temp HOME, exactly the
 * process a box runs, minus ssh. Exec is the fake box's (`fake-box.ts`) over the same folder.
 */
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import fs, { appendFileSync, existsSync, mkdtempSync, readFileSync, readdirSync, rmSync, truncateSync, writeFileSync } from 'node:fs';
import { syncBuiltinESMExports } from 'node:module';
import os from 'node:os';
import path from 'node:path';
import { PassThrough } from 'node:stream';
import { after, describe, test } from 'node:test';
import { OUTBOX_PROTOCOL_VERSION } from '@shephrd/shared';
import { type BridgeDeps, CloudBridge } from './bridge.ts';
import { MAX_FRAME_BYTES, RELAY_COMMAND, RELAY_JS, type RelayProcess, relayBootstrap } from './channel.ts';
import { fakeBoxes, newBoxHome } from './fake-box.ts';
import { InstaboxProvider, spawnRelay } from './instabox.ts';

const root = mkdtempSync(path.join(os.tmpdir(), 'chan-'));
const cleanups: (() => void)[] = [];
after(() => {
  for (const c of cleanups) c();
  rmSync(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
});

const pluginFile = path.resolve(import.meta.dirname, '../../../plugins/claude-code/mcp/cloud-call.mjs');
const { cloudCall } = (await import(pluginFile)) as { cloudCall(tool: string, args: unknown, o: Record<string, unknown>): Promise<{ ok?: boolean; pending?: boolean; id?: string; result?: unknown }> };

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
async function until(what: string, ok: () => unknown, ms = 10_000) {
  for (const end = Date.now() + ms; !ok(); ) {
    if (Date.now() > end) assert.fail(`never happened: ${what}`);
    await sleep(5);
  }
}
const alive = (pid: number) => {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
};

let n = 0;
/** A box folder, a bridge with the real relay, and polls slow enough (`pollMs`) that only the channel can be quick. */
async function setup(deps: Partial<BridgeDeps> = {}, opts: { relayHome?: string; openRelay?: () => RelayProcess; before?: string } = {}) {
  const home = newBoxHome(root, `box${++n}`);
  const outbox = path.join(home, '.shephrd/outbox.jsonl');
  if (opts.before) writeFileSync(outbox, opts.before);
  const f = fakeBoxes();
  const box = (await f.provider.create({ name: 'b', snapshot: null, template: 't', vcpus: 2, memMib: 4096, env: {}, secrets: [], meta: { shephrd: '1' }, autoSuspendMin: 10, deleteAfterHours: 24 })).id;
  f.homes.set(box, home);
  const relays: RelayProcess[] = [];
  f.provider.openRelay = (_id, command) => {
    const r = opts.openRelay?.() ?? spawnRelay(command, { PATH: process.env.PATH, HOME: opts.relayHome ?? home });
    relays.push(r);
    return r;
  };
  const ran: { route: string; body: Record<string, unknown>; offset: number }[] = [];
  const offsets = new Map<string, number>();
  let gate: Promise<void> | null = null;
  const bridge = new CloudBridge(f.provider, {
    loopback: async ({ route, body }) => {
      ran.push({ route, body: body ?? {}, offset: offsets.get(box) ?? 0 });
      await gate;
      return { status: 200, body: { n: ran.length } };
    },
    reportState: async () => {},
    offsets: { load: (b) => offsets.get(b) ?? 0, save: (b, o) => void offsets.set(b, o) },
    fastPollMs: 20,
    pollMs: 60_000,
    channelPollMs: 60_000,
    channelBackoffMs: 50,
    ...deps,
  });
  cleanups.push(() => {
    bridge.stop();
    for (const r of relays) r.kill('SIGKILL');
  });
  const write = (o: unknown) => appendFileSync(outbox, `${JSON.stringify(o)}\n`);
  return {
    home,
    outbox,
    box,
    bridge,
    ran,
    offsets,
    relays,
    write,
    call: (id: string, query = id) => write({ id, v: OUTBOX_PROTOCOL_VERSION, ts: Date.now(), kind: 'call', tool: 'recall', args: { query } }),
    hook: (id: string, event = 'PostToolUse') => write({ id, v: OUTBOX_PROTOCOL_VERSION, ts: Date.now(), kind: 'hook', body: { event, id } }),
    replied: (id: string) => existsSync(path.join(home, '.shephrd/inbox', `${id}.json`)),
    hooks: () => ran.filter((r) => r.route === '/api/hooks/claude').map((r) => r.body.id),
    calls: () => ran.filter((r) => r.route.startsWith('/api/mcp/recall')).map((r) => r.route.split('q=')[1]),
    inboxExecs: () => f.execs.filter((e) => e.script.includes('SHEPHRD_INBOX_OK')).length,
    reads: () => f.execs.filter((e) => e.script.includes('tail -c')).length,
    hold: () => {
      let open = () => {};
      gate = new Promise<void>((r) => (open = r));
      return () => {
        gate = null;
        open();
      };
    },
    async up(state: 'working' | 'idle' = 'working') {
      bridge.track(box, 'w1:p7', state);
      bridge.start();
      if (state === 'working') await until('the channel is up', () => bridge.channelUp(box));
    },
  };
}

describe('push channel: the real relay', () => {
  test('a plugin call round-trips with no exec write, and the offset is saved before it runs', async () => {
    const h = await setup();
    await h.up();
    const reads = h.reads();
    for (let i = 0; i < 5; i++) assert.equal((await cloudCall('recall', { query: `q${i}` }, { home: h.home, timeoutMs: 5000 })).ok, true);
    assert.equal(h.ran.length, 5);
    assert.ok(h.ran[0]!.offset > 0);
    assert.equal(h.offsets.get(h.box), fs.statSync(h.outbox).size);
    assert.deepEqual([h.inboxExecs(), h.reads() - reads], [0, 0], 'the polls had no part in it');
    assert.deepEqual(readdirSync(path.join(h.home, '.shephrd/inbox')), [], 'no tmp file left, every reply taken');
  });

  test('poll and channel racing over the same bytes: every entry once, hooks in order', async () => {
    // A poll every pulse, against a channel that is pushing the same lines.
    const h = await setup({ fastPollMs: 2, pollMs: 0, channelPollMs: 0 });
    await h.up();
    const want: string[] = [];
    for (let i = 0; i < 300; i++) {
      h.hook(`h${i}`);
      want.push(`h${i}`);
      if (i % 10 === 0) h.call(`c${i}`);
      if (i % 25 === 0) await sleep(3);
    }
    await until('all ran', () => h.ran.length >= 330);
    await sleep(100);
    assert.deepEqual(h.hooks(), want);
    assert.equal(new Set(h.calls()).size, 30);
    assert.equal(h.calls().length, 30);
    await until('all replied', () => h.replied('c290'));
  });

  test('a backlog larger than a chunk and the queue limit, written before it connected', async () => {
    const lines = Array.from({ length: 4000 }, (_, i) => `${JSON.stringify({ id: `h${i}`, v: 1, ts: 1, kind: 'hook', body: { event: 'PostToolUse', id: `h${i}`, pad: 'é'.repeat(150) } })}\n`);
    const h = await setup({}, { before: lines.join('') });
    await h.up();
    await until('all delivered', () => h.ran.length >= 4000, 20_000);
    assert.deepEqual(h.hooks(), lines.map((_, i) => `h${i}`));
    assert.equal(h.offsets.get(h.box), Buffer.byteLength(lines.join('')));
  });

  test('killed mid-call: the route runs once, the reply goes by exec, and the channel comes back', async () => {
    const h = await setup();
    await h.up();
    const release = h.hold();
    h.call('k1');
    await until('the call runs', () => h.ran.length === 1);
    h.relays[0]!.kill('SIGKILL');
    await until('the bridge saw it', () => !h.bridge.channelUp(h.box));
    release();
    await until('replied', () => h.replied('k1'));
    assert.equal(h.inboxExecs(), 1);
    await until('reconnected', () => h.bridge.channelUp(h.box));
    h.call('k2');
    await until('replied', () => h.replied('k2'));
    assert.deepEqual(h.calls(), ['k1', 'k2']);
    assert.equal(h.inboxExecs(), 1, 'k2 went over the new channel');
  });

  test('a line written in pieces runs once, when it is whole; a repeated id never runs again', async () => {
    const h = await setup();
    await h.up();
    const line = JSON.stringify({ id: 'p1', v: OUTBOX_PROTOCOL_VERSION, ts: 1, kind: 'call', tool: 'recall', args: { query: 'p1' } });
    h.call('p0');
    appendFileSync(h.outbox, line.slice(0, 40));
    await until('the whole line ran', () => h.replied('p0'));
    await sleep(50);
    assert.deepEqual(h.calls(), ['p0']);
    appendFileSync(h.outbox, `${line.slice(40)}\n`);
    await until('p1 ran', () => h.replied('p1'));
    h.call('p1');
    h.call('p2');
    await until('p2 ran', () => h.replied('p2'));
    assert.deepEqual(h.calls(), ['p0', 'p1', 'p2']);
  });

  test('a truncated outbox starts over, through an exec read, without re-running anything', async () => {
    const h = await setup();
    await h.up();
    h.call('t1');
    h.call('t2');
    await until('both ran', () => h.replied('t2'));
    truncateSync(h.outbox, 0);
    await until('the offset is reset', () => h.offsets.get(h.box) === 0);
    h.call('t2');
    h.call('t3');
    await until('t3 ran', () => h.replied('t3'));
    assert.deepEqual(h.calls(), ['t1', 't2', 't3']);
    assert.equal(h.bridge.channelUp(h.box), true);
    assert.equal(h.relays.length, 1, 'the same channel carried on');
  });

  test('wedged (stopped, not dead): the poll takes over, and the relay is killed', async () => {
    const h = await setup({ pollMs: 50, channelBackoffMs: 60_000, channelTimings: { pingMs: 50, suspectMs: 200, deadMs: 600 } });
    await h.up();
    const pid = h.relays[0]!.pid!;
    process.kill(pid, 'SIGSTOP');
    h.call('w1');
    await until('answered without the channel', () => h.replied('w1'));
    assert.equal(h.inboxExecs(), 1);
    await until('the relay is gone', () => !alive(pid));
    assert.equal(h.bridge.channelUp(h.box), false);
    h.call('w2');
    await until('still answered', () => h.replied('w2'));
    assert.deepEqual(h.calls(), ['w1', 'w2']);
  });

  test('wedged with a reply in flight: unacknowledged, it goes by exec', async () => {
    const h = await setup({ channelBackoffMs: 60_000, channelTimings: { ackMs: 150 } });
    await h.up();
    const release = h.hold();
    h.call('a1');
    await until('the call runs', () => h.ran.length === 1);
    process.kill(h.relays[0]!.pid!, 'SIGSTOP');
    release();
    await until('replied', () => h.replied('a1'));
    assert.equal(h.inboxExecs(), 1);
    assert.equal(h.bridge.channelUp(h.box), false);
    assert.equal(h.ran.length, 1);
  });

  test('never opened for an idle box; closed on Stop, untrack and stop, with no process left', async () => {
    const idle = await setup();
    await idle.up('idle');
    await sleep(100);
    assert.equal(idle.relays.length, 0);
    idle.bridge.markWorking('w1:p7');
    await until('opened once it works', () => idle.bridge.channelUp(idle.box));
    idle.hook('s', 'Stop');
    await until('its relay exited', () => !alive(idle.relays[0]!.pid!));
    assert.equal(idle.bridge.stateOf('w1:p7'), 'idle');
    await sleep(100);
    assert.equal(idle.relays.length, 1, 'and it is not reopened');
    for (const end of ['untrack', 'stop'] as const) {
      const h = await setup();
      await h.up();
      if (end === 'untrack') h.bridge.untrack(h.box);
      else h.bridge.stop();
      await until(`${end}: its relay exited`, () => !alive(h.relays[0]!.pid!));
    }
  });

  test('a relay in another home (no outbox there) is refused, and polling carries on', async () => {
    const other = path.join(root, 'elsewhere');
    fs.mkdirSync(other);
    const h = await setup({ pollMs: 20, channelBackoffMs: 60_000 }, { relayHome: other });
    h.bridge.track(h.box, 'w1:p7');
    h.bridge.start();
    h.call('o1');
    await until('answered by the poll', () => h.replied('o1'));
    await until('the relay ended', () => !alive(h.relays[0]!.pid!));
    assert.equal(h.bridge.channelUp(h.box), false);
    assert.deepEqual(readdirSync(other), []);
  });

  test('a channel that worked and closed at the end of a turn clears the backoff of earlier failures', async () => {
    let fail = true;
    const h = await setup({ channelBackoffMs: 40 }, { openRelay: () => (fail ? spawnRelay(['/nonexistent/instabox'], {}) : scripted().proc) });
    h.bridge.track(h.box, 'w1:p7');
    h.bridge.start();
    await until('four failures (the next wait is 640 ms)', () => h.relays.length === 4);
    fail = false;
    h.relays.length = 0;
    await until('opened', () => h.relays.length === 1);
    h.relays[0]!.stdout.push('SHEPHRD_CH {"t":"hello","exists":true,"size":0}\n');
    await until('up', () => h.bridge.channelUp(h.box));
    h.relays[0]!.stdout.push(`SHEPHRD_CH ${JSON.stringify({ t: 'data', from: 0, size: 70, b: Buffer.from(`${JSON.stringify({ id: 's', v: 1, ts: 1, kind: 'hook', body: { event: 'Stop' } })}\n`).toString('base64') })}\n`);
    await until('idle', () => h.bridge.stateOf('w1:p7') === 'idle' && !h.bridge.channelUp(h.box));
    h.bridge.markWorking('w1:p7');
    await until('opened again', () => h.relays.length === 2);
    h.relays[1]!.kill('SIGKILL');
    const t0 = Date.now();
    await until('and again', () => h.relays.length === 3);
    assert.ok(Date.now() - t0 < 300, `waited ${Date.now() - t0} ms, as if the turn in between had failed`);
  });

  test('a delivery that throws with a long backlog queued does not stop the box for good', async () => {
    let thrown = 0;
    const before = Array.from({ length: 1500 }, (_, i) => `${JSON.stringify({ id: `h${i}`, v: 1, ts: 1, kind: 'hook', body: { event: 'PostToolUse', id: `h${i}`, transcript_path: '/t' } })}\n`).join('');
    const h = await setup({ channelPollMs: 50, transcriptPath: () => { if (!thrown++) throw new Error('boom'); } }, { before });
    h.bridge.track(h.box, 'w1:p7');
    h.bridge.start();
    await until('all delivered', () => h.hooks().length >= 1500);
    assert.equal(h.hooks().length, 1500);
  });

  test('out of file descriptors: the channel fails to open, and the server lives', () => {
    const src = path.resolve(import.meta.dirname);
    const script = `
      const fs = await import('node:fs');
      const { spawnRelay } = await import('${src}/instabox.ts');
      const { BoxChannel } = await import('${src}/channel.ts');
      const held = [];
      try { for (;;) held.push(fs.openSync('/dev/null', 'r')); } catch {}
      let threw = false;
      try { new BoxChannel(spawnRelay(['bash', '-s'], process.env), { closed() {} }); } catch { threw = true; }
      for (const f of held) fs.closeSync(f);
      setTimeout(() => { console.log(threw ? 'survived' : 'opened'); process.exit(0); }, 200);`;
    const r = spawnSync('bash', ['-c', 'ulimit -n 80; exec "$0" "$@"', process.execPath, '--disable-warning=ExperimentalWarning', '--input-type=module', '-e', script], { encoding: 'utf8', env: process.env });
    assert.equal(r.stdout.trim(), 'survived', r.stderr);
  });

  test('no relay in the box at all (bash or node missing, ssh refused): polling as before', async () => {
    const h = await setup({ pollMs: 20, channelBackoffMs: 60_000 }, { openRelay: () => spawnRelay(['/nonexistent/instabox'], {}) });
    h.bridge.track(h.box, 'w1:p7');
    h.bridge.start();
    h.call('x1');
    await until('answered by the poll', () => h.replied('x1'));
    assert.equal(h.bridge.channelUp(h.box), false);
  });
});

/** A relay the test speaks for: what a hostile or broken box could send. */
function scripted() {
  const stdin = new PassThrough();
  const stdout = new PassThrough();
  const got: Record<string, any>[] = [];
  let exit: (why: string) => void = () => {};
  let buf = '';
  const say = (o: unknown) => stdout.write(`SHEPHRD_CH ${JSON.stringify(o)}\n`);
  stdin.on('data', (d: Buffer) => {
    buf += d.toString();
    for (let nl; (nl = buf.indexOf('\n')) >= 0; buf = buf.slice(nl + 1)) {
      if (!buf.startsWith('{')) continue;
      const m = JSON.parse(buf.slice(0, nl));
      got.push(m);
      if (m.t === 'ping') say({ t: 'pong', n: m.n, size: 0 });
    }
  });
  stdin.on('end', () => exit('eof'));
  const proc: RelayProcess = { stdin, stdout, stderr: new PassThrough(), onExit: (f) => (exit = f), kill: () => exit('killed') };
  return { proc, got, say, raw: (s: string) => stdout.write(s) };
}

describe('push channel: a box that lies', () => {
  const ends: [what: string, act: (s: ReturnType<typeof scripted>) => void][] = [
    ['a frame nobody asked for', (s) => (s.say({ t: 'short', size: 0 }), s.say({ t: 'short', size: 0 }), s.say({ t: 'short', size: 0 }))],
    ['a frame over the limit', (s) => s.raw('x'.repeat(MAX_FRAME_BYTES + 10))],
    ['data that is not whole lines', (s) => s.say({ t: 'data', from: 0, size: 5, b: Buffer.from('{"id"').toString('base64') })],
    ['a frame that is not JSON', (s) => s.raw('SHEPHRD_CH {oops\n')],
    ['a size that is not one', (s) => s.say({ t: 'data', from: 0, size: -1, b: 'Cg==' })],
  ];
  for (const [what, act] of ends)
    test(`${what} ends the channel`, async () => {
      const s = scripted();
      const h = await setup({ channelBackoffMs: 60_000 }, { openRelay: () => s.proc });
      h.bridge.track(h.box, 'w1:p7');
      h.bridge.start();
      await until('opened', () => h.relays.length);
      s.say({ t: 'hello', exists: true, size: 0 });
      await until('up', () => h.bridge.channelUp(h.box));
      act(s);
      await until('ended', () => !h.bridge.channelUp(h.box));
      assert.equal(h.ran.length, 0);
    });

  test('a claim that the outbox shrank never resets the offset by itself: exec disagrees, so the channel goes', async () => {
    const s = scripted();
    const h = await setup({ channelBackoffMs: 60_000 }, { openRelay: () => s.proc });
    h.call('c1');
    h.bridge.track(h.box, 'w1:p7');
    await h.bridge.tick();
    assert.equal(h.ran.length, 1);
    const offset = h.offsets.get(h.box);
    h.bridge.start();
    await until('opened', () => h.relays.length);
    s.raw('Welcome to the box\n');
    s.say({ t: 'hello', exists: true, size: 9999 });
    await until('up', () => h.bridge.channelUp(h.box));
    s.say({ t: 'short', size: 0 });
    await until('dropped', () => !h.bridge.channelUp(h.box));
    assert.equal(h.offsets.get(h.box), offset);
    assert.equal(h.ran.length, 1);
  });

  test('bytes past the offset are not taken (nothing is skipped); the channel is told the offset again', async () => {
    const s = scripted();
    const h = await setup({}, { openRelay: () => s.proc });
    h.bridge.track(h.box, 'w1:p7');
    h.bridge.start();
    await until('opened', () => h.relays.length);
    s.say({ t: 'hello', exists: true, size: 0 });
    await until('seek', () => s.got.some((m) => m.t === 'seek'));
    s.say({ t: 'data', from: 500, size: 600, b: Buffer.from(`${JSON.stringify({ id: 'g', v: 1, ts: 1, kind: 'hook', body: { event: 'Stop' } })}\n`).toString('base64') });
    await until('a second seek', () => s.got.filter((m) => m.t === 'seek').length === 2);
    assert.equal(s.got.filter((m) => m.t === 'seek')[1]!.o, 0);
    assert.equal(h.ran.length, 0);
  });

  test('it answers pings but sends nothing: the poll notices, delivers, and drops it', async () => {
    const s = scripted();
    const h = await setup({ channelPollMs: 20, channelBackoffMs: 60_000 }, { openRelay: () => s.proc });
    h.bridge.track(h.box, 'w1:p7');
    h.bridge.start();
    await until('opened', () => h.relays.length);
    s.say({ t: 'hello', exists: true, size: 0 });
    await until('up', () => h.bridge.channelUp(h.box));
    for (let i = 0; h.bridge.channelUp(h.box) && i < 200; i++) {
      h.hook(`m${i}`);
      await sleep(25);
    }
    assert.equal(h.bridge.channelUp(h.box), false);
    assert.equal(new Set(h.hooks()).size, h.hooks().length);
  });
});

test('what a box says on its way out, and its bad lines, can neither forge nor flood the log', async () => {
  const lines: string[] = [];
  const real = console.error;
  console.error = (...a: unknown[]) => void lines.push(a.join(' '));
  try {
    const s = scripted();
    const h = await setup({ channelBackoffMs: 60_000 }, { openRelay: () => s.proc });
    h.bridge.track(h.box, 'w1:p7');
    h.bridge.start();
    await until('opened', () => h.relays.length);
    s.say({ t: 'hello', exists: true, size: 0 });
    await until('up', () => h.bridge.channelUp(h.box));
    for (let i = 0; i < 20; i++) {
      s.say({ t: 'data', from: i * 4, size: i * 4 + 4, b: Buffer.from('bad\n').toString('base64') });
      await until('taken', () => h.offsets.get(h.box) === i * 4 + 4);
    }
    (s.proc.stderr as PassThrough).write('bye\n[cloud] forged\u001b[2J line\n');
    await sleep(20);
    s.proc.kill('SIGKILL');
    await until('ended', () => !h.bridge.channelUp(h.box));
  } finally {
    console.error = real;
  }
  assert.equal(lines.filter((l) => l.includes('valid entries')).length, 1, lines.join('\n'));
  const end = lines.find((l) => l.includes('forged'))!;
  // eslint-disable-next-line no-control-regex
  assert.doesNotMatch(end, /[\u0000-\u001f]/);
});

test('the relay command: the script only on stdin, one line, and nothing the liveness probe would match', () => {
  assert.deepEqual(RELAY_COMMAND, ['bash', '-s']);
  assert.equal(relayBootstrap().indexOf('\n'), relayBootstrap().length - 1);
  assert.doesNotMatch(RELAY_JS + relayBootstrap(), /claude/i, 'bridge.ts AGENT_PROBE_SCRIPT greps process command lines for it');
  const argv = new InstaboxProvider().relayArgv('m_abc123', RELAY_COMMAND);
  const opts = argv.slice(argv.indexOf('--') + 1);
  assert.ok(opts.includes('-T') && !opts.includes('-t'));
  assert.ok(opts.includes('ForwardAgent=no') && opts.includes('ClearAllForwardings=yes') && opts.includes('BatchMode=yes'));
  assert.deepEqual(opts.slice(-2), RELAY_COMMAND);
  assert.throws(() => new InstaboxProvider().relayArgv('x; rm -rf ~', RELAY_COMMAND));
});

describe('the plugin waiting for its reply', () => {
  const answer = (home: string) => {
    const line = readFileSync(path.join(home, '.shephrd/outbox.jsonl'), 'utf8').trim().split('\n').at(-1)!;
    const inbox = path.join(home, '.shephrd/inbox');
    const { id } = JSON.parse(line);
    writeFileSync(path.join(inbox, `.${id}.tmp`), JSON.stringify({ id, ok: true, result: 1 }));
    fs.renameSync(path.join(inbox, `.${id}.tmp`), path.join(inbox, `${id}.json`));
  };

  test('wakes on the file, not on the poll', async () => {
    const home = newBoxHome(root, 'watch');
    const t0 = Date.now();
    const p = cloudCall('recall', {}, { home, timeoutMs: 20_000, pollMs: 10_000 });
    setTimeout(() => answer(home), 50);
    assert.equal((await p).ok, true);
    assert.ok(Date.now() - t0 < 5000);
  });

  test('without fs.watch it still polls', async () => {
    const real = fs.watch;
    fs.watch = (() => {
      throw new Error('ENOSPC');
    }) as unknown as typeof fs.watch;
    syncBuiltinESMExports();
    try {
      const home = newBoxHome(root, 'nowatch');
      const p = cloudCall('recall', {}, { home, timeoutMs: 5000 });
      setTimeout(() => answer(home), 50);
      assert.equal((await p).ok, true);
    } finally {
      fs.watch = real;
      syncBuiltinESMExports();
    }
  });
});
