import assert from 'node:assert/strict';
import { test } from 'node:test';
import type { Orchestrator } from '@shephrd/shared';
import type { PaneProcessInfo } from '../herdr/client.ts';
import { InstaboxProvider } from './instabox.ts';
import { cloudLinkCard, screenIsStale } from './link-card.ts';
import { ATTACH_COMMAND } from './prework.ts';
import { FakeProvider } from './provider.ts';
import { DEFAULT_BACKOFF_MS, DEFAULT_MAX_ATTEMPTS, MirrorReattach, ReattachError, foreground, readDrop } from './reattach.ts';
import { attachLine, mirrorPanes } from './session.ts';

// A dropped mirror tab, against a fake terminal and FakeProvider: no herdr, no box. The shapes (process info, the
// screen after a drop, the prompt's glyphs) are the ones read off real panes on 2026-12-02.

const BOX = 'box-1';
const PANE = 'w1:p9';
const PROMPT = '(main) shephrd ツ';
/** The same prompt after a command failed: only the glyph differs. */
const PROMPT_FAILED = '(main) shephrd ✖';
const DROP_SCREEN = ['✶ Dilly-dallying… (5m 21s · ↓ 8.1k tokens)', '❯ Read from remote host ssh.instabox.sh: Connection reset by peer', 'Connection to ssh.instabox.sh closed.──────────────', 'client_loop: send disconnect: Broken pipecycle) · esc to interrupt', PROMPT_FAILED];

const SHELL_PID = 68100;
const shellInfo = (): PaneProcessInfo => ({ pane_id: PANE, shell_pid: SHELL_PID, foreground_process_group_id: SHELL_PID, foreground_processes: [{ pid: SHELL_PID, name: 'zsh', argv0: 'zsh', argv: ['-zsh'], cmdline: '-zsh' }] });
const sshInfo = (): PaneProcessInfo => ({
  pane_id: PANE,
  shell_pid: SHELL_PID,
  foreground_process_group_id: 85407,
  foreground_processes: [{ pid: 85407, name: 'ssh', argv0: '/usr/bin/ssh', cmdline: `/usr/bin/ssh -p 2222 -i /Users/u/.config/instabox/ssh/id_ed25519 -o CertificateFile=/Users/u/.config/instabox/ssh/${BOX}-cert.pub ${BOX}@ssh.instabox.sh -t tmux new-session -A -s agent` }],
});
const vimInfo = (): PaneProcessInfo => ({ pane_id: PANE, shell_pid: SHELL_PID, foreground_process_group_id: 90001, foreground_processes: [{ pid: 90001, name: 'vim', argv0: 'vim', cmdline: 'vim notes.md' }] });

/** A fake pane: a screen, a foreground, and a shell that "runs" what is typed when Enter arrives. */
function harness(opts: { attachWorks?: boolean | (() => boolean); backoffMs?: number[]; maxAttempts?: number; panes?: () => { paneId: string; boxId: string }[] | null; slowRetryMs?: number; stuck?: boolean } = {}) {
  const p = new FakeProvider();
  p.boxes.set(BOX, { id: BOX, name: 'shephrd-r1', state: 'running', meta: { shephrd: '1' } });
  const line = attachLine(p, BOX);
  const term = { info: shellInfo(), screen: [...DROP_SCREEN], input: '' };
  const typed: string[] = [];
  const keys: string[][] = [];
  const changes: string[] = [];
  const attached: string[] = [];
    let now = 1_000_000;
  const works = () => (typeof opts.attachWorks === 'function' ? opts.attachWorks() : (opts.attachWorks ?? true));
  const w = new MirrorReattach({
    herdr: {
      processInfo: async () => term.info,
      readScreen: async () => term.screen.join('\n'),
      sendText: async (_pane, text) => {
        typed.push(text);
        term.input += text;
        term.screen[term.screen.length - 1] += ` ${text}`;
      },
      sendKeys: async (_pane, k) => {
        keys.push(k);
        // Ctrl+C: the shell leaves the line (with whatever is typed on it) and draws a fresh prompt below. Ctrl+U: clears the line.
        if (k.includes('ctrl+c') && !opts.stuck) {
          term.input = '';
          term.screen.push(PROMPT_FAILED);
        }
        if (k.includes('ctrl+u')) {
          term.input = '';
          term.screen[term.screen.length - 1] = PROMPT_FAILED;
        }
        if (!k.includes('enter')) return;
        const ran = term.input;
        term.input = '';
        if (ran === line && works()) term.info = sshInfo();
        else term.screen.push(ran === line ? 'instabox: the gateway refused the session' : `zsh: command not found: ${ran.split(' ')[0]}`, PROMPT_FAILED);
      },
    },
    provider: p,
    panes: opts.panes ?? (() => [{ paneId: PANE, boxId: BOX }]),
    attachLine: (boxId) => attachLine(p, boxId),
    cancelGapMs: 0,
    slowRetryMs: opts.slowRetryMs,
    openGraceMs: 60_000,
    onChange: (pane) => void changes.push(pane),
    onAttached: (pane) => void attached.push(pane),
    now: () => now,
    backoffMs: opts.backoffMs,
    maxAttempts: opts.maxAttempts,
  });
  return {
    p,
    w,
    term,
    typed,
    keys,
    changes,
    attached,
    line,
    advance: (ms: number) => (now += ms),
    /** The ssh session ends again: back at the shell, with ssh's goodbye and a prompt. */
    drop: () => {
      term.info = shellInfo();
      term.screen.push('Connection to ssh.instabox.sh closed by remote host.', 'Connection to ssh.instabox.sh closed.', PROMPT_FAILED);
    },
    /** One watcher pass after `ms` more milliseconds. */
    pass: async (ms = 5000) => {
      now += ms;
      await w.tick();
    },
  };
}

test('foreground: the shell alone is a drop, ssh is attached, anything else is yours', () => {
  assert.equal(foreground(shellInfo(), BOX), 'shell');
  assert.equal(foreground(sshInfo(), BOX), 'attached');
  assert.equal(foreground(vimInfo(), BOX), 'busy');
  // An ssh to somewhere else, another box included, is not the mirror.
  assert.equal(foreground({ ...sshInfo(), foreground_processes: [{ pid: 85407, name: 'ssh', argv0: 'ssh', cmdline: 'ssh box-2@ssh.instabox.sh' }] }, BOX), 'busy');
  assert.equal(foreground({ ...sshInfo(), foreground_processes: [{ pid: 85407, name: 'ssh', argv0: 'ssh', cmdline: 'ssh prod.example.com' }] }, BOX), 'busy');
  // Nothing to go on: herdr gave no processes, or the shell has exited.
  assert.equal(foreground({ pane_id: PANE, shell_pid: SHELL_PID, foreground_processes: [] }, BOX), 'unknown');
  assert.equal(foreground({ pane_id: PANE, shell_pid: null, foreground_processes: [] }, BOX), 'unknown');
  assert.equal(foreground(null, BOX), 'unknown');
  // The shell's pid but another process group in the foreground, or a "shell" that isn't one by name: not a plain drop.
  assert.equal(foreground({ ...shellInfo(), foreground_process_group_id: 70000 }, BOX), 'unknown');
  assert.equal(foreground({ ...shellInfo(), foreground_process_group_id: null }, BOX), 'unknown');
  assert.equal(foreground({ ...shellInfo(), foreground_processes: [{ pid: SHELL_PID, name: 'python3', argv0: 'python3' }] }, BOX), 'unknown');
});

test('readDrop: only a disconnect followed by a bare prompt is safe', () => {
  const line = 'instabox ssh box-1 -- -t tmux';
  assert.equal(readDrop(DROP_SCREEN.join('\n'), line).safe, true);
  // ssh has not handed the terminal back yet.
  const early = readDrop(DROP_SCREEN.slice(0, 4).join('\n'), line);
  assert.deepEqual([early.safe, early.wait], [false, true]);
  // You ran something after the drop.
  const ran = readDrop([...DROP_SCREEN.slice(0, 4), `${PROMPT_FAILED} ls`, 'README.md  server', 'mac  docs', PROMPT].join('\n'), line);
  assert.deepEqual([ran.safe, ran.wait], [false, false]);
  // No sign of a drop at all (you detached tmux yourself, or the agent's session ended).
  assert.equal(readDrop(['[detached (from session agent)]', PROMPT].join('\n'), line).safe, false);
  // Text left on the prompt line is no reason to hand the tab over: `type` clears the line and checks it before typing.
  assert.equal(readDrop([...DROP_SCREEN.slice(0, 4), `${PROMPT_FAILED} continue please`].join('\n'), line).safe, true);
  // A command with no output (`cd x`) still leaves its own line: two lines after the message is not a bare prompt.
  assert.equal(readDrop([...DROP_SCREEN.slice(0, 4), `${PROMPT_FAILED} cd server`, PROMPT].join('\n'), line).safe, false);
  // Output that merely sounds like a network error is not ssh's goodbye.
  assert.equal(readDrop(['curl: (28) Operation timed out', 'write: Broken pipe', PROMPT].join('\n'), line).safe, false);
});

test('readDrop: after our own failed attach line, typing after it is seen', () => {
  const line = 'instabox ssh box-1 -- -t tmux';
  const failed = [...DROP_SCREEN.slice(0, 4), `${PROMPT_FAILED} ${line}`, 'instabox: the gateway refused the session', PROMPT_FAILED];
  const r = readDrop(failed.join('\n'), line);
  assert.equal(r.safe, true);
  assert.equal(readDrop([...failed.slice(0, -1), `${PROMPT_FAILED} git status`].join('\n'), line).safe, false);
  assert.equal(readDrop([...failed, 'On branch main', PROMPT].join('\n').replace(`${PROMPT_FAILED}\nOn branch`, `${PROMPT_FAILED} git status\nOn branch`), line).safe, false);
  // The attach line typed but not yet run: wait, don't type it twice.
  const pending = readDrop([...DROP_SCREEN.slice(0, 4), `${PROMPT_FAILED} ${line}`].join('\n'), line);
  assert.deepEqual([pending.safe, pending.wait], [false, true]);
});

test('a dropped mirror is reattached by itself: the fixed attach line, once, after the screen settled', async () => {
  const h = harness();
  await h.w.tick();
  // First look: the drop is seen and said, nothing typed yet.
  assert.deepEqual(h.typed, []);
  assert.equal(h.w.link(PANE)?.state, 'reconnecting');
  assert.equal(h.w.link(PANE)?.canReconnect, false);
  await h.pass();
  assert.deepEqual(h.typed, [h.line]);
  assert.deepEqual(h.keys, [['ctrl+c'], ['ctrl+c'], ['enter']]);
  assert.deepEqual(h.p.attachArgv(BOX, ATTACH_COMMAND).slice(0, 2), ['fake-ssh', BOX]);
  // Attached again: the link clears and herdr's agent state is reported afresh.
  await h.pass();
  assert.equal(h.w.link(PANE), null);
  assert.deepEqual(h.attached, [PANE]);
  assert.ok(h.changes.length >= 2);
  // Nothing more is typed while it stays attached.
  for (let i = 0; i < 5; i++) await h.pass();
  assert.deepEqual(h.typed, [h.line]);
  // The box was only ever listed, never exec'd (a list doesn't wake a box).
  assert.deepEqual([...new Set(h.p.calls.map((c) => c.op))], ['list']);
});

test('a paused box is not reattached: the link says paused, and it reattaches once the box runs again', async () => {
  const h = harness();
  h.p.boxes.get(BOX)!.state = 'paused';
  for (let i = 0; i < 6; i++) await h.pass(31_000);
  assert.deepEqual(h.typed, []);
  assert.deepEqual(h.keys, []);
  const link = h.w.link(PANE)!;
  assert.equal(link.state, 'paused');
  assert.equal(link.canReconnect, false);
  assert.match(link.detail, /paused/);
  // Reconnect is refused too: nothing is typed for a paused box.
  await assert.rejects(h.w.reconnect(PANE), (e: ReattachError) => e.status === 409 && /paused/.test(e.message));
  assert.deepEqual(h.typed, []);
  // A message woke it (exec wakes a box): the tab comes back by itself.
  h.p.boxes.get(BOX)!.state = 'running';
  await h.pass(31_000);
  await h.pass();
  assert.deepEqual(h.typed, [h.line]);
});

test('a deleted box is not reattached: the link says deleted', async () => {
  const h = harness();
  h.p.boxes.delete(BOX);
  for (let i = 0; i < 4; i++) await h.pass(31_000);
  assert.deepEqual(h.typed, []);
  assert.equal(h.w.link(PANE)?.state, 'deleted');
  await assert.rejects(h.w.reconnect(PANE), (e: ReattachError) => e.status === 409 && /deleted/.test(e.message));
});

test("Instabox unreachable: nothing is typed until the box's state is known", async () => {
  const h = harness();
  const list = h.p.list.bind(h.p);
  h.p.list = async () => {
    throw new Error('offline');
  };
  for (let i = 0; i < 4; i++) await h.pass(31_000);
  assert.deepEqual(h.typed, []);
  assert.equal(h.w.link(PANE)?.state, 'reconnecting');
  h.p.list = list;
  await h.pass(31_000);
  await h.pass();
  assert.deepEqual(h.typed, [h.line]);
});

test('you ran something in the dropped tab: nothing is typed, Reconnect is offered and works', async () => {
  const h = harness();
  h.term.screen.push('README.md  server', PROMPT);
  h.term.screen[DROP_SCREEN.length - 1] = `${PROMPT_FAILED} ls`;
  for (let i = 0; i < 15; i++) await h.pass();
  assert.deepEqual(h.typed, []);
  assert.deepEqual(h.keys, []);
  const link = h.w.link(PANE)!;
  assert.equal(link.state, 'detached');
  assert.equal(link.canReconnect, true);
  // Reconnect: the line is cleared first, then the same fixed attach line.
  assert.deepEqual(await h.w.reconnect(PANE), { ok: true, already: false });
  assert.deepEqual(h.keys, [['ctrl+c'], ['ctrl+c'], ['enter']]);
  assert.deepEqual(h.typed, [h.line]);
  await h.pass();
  assert.equal(h.w.link(PANE), null);
  assert.deepEqual(await h.w.reconnect(PANE), { ok: true, already: true });
});

test('text left on the prompt line is cleared first and never typed over; the prompt is read fresh, none remembered', async () => {
  const h = harness();
  h.term.screen[h.term.screen.length - 1] = `${PROMPT_FAILED} please continue`;
  h.term.input = 'please continue';
  await h.w.tick();
  await h.pass();
  // Two Ctrl+C (the half-typed text goes), then only the attach line, then Enter: the line ran as the prompt + our text.
  assert.deepEqual(h.keys, [['ctrl+c'], ['ctrl+c'], ['enter']]);
  assert.deepEqual(h.typed, [h.line]);
  await h.pass();
  assert.equal(h.w.link(PANE), null);
});

test('a prompt line that cannot be shown empty gets nothing typed and no Enter', async () => {
  // A shell (or a program in raw mode) that ignores Ctrl+C: the last two lines never show two identical prompts.
  const h = harness({ stuck: true });
  h.term.screen[h.term.screen.length - 1] = `${PROMPT_FAILED} rm -rf build`;
  h.term.input = 'rm -rf build';
  await h.w.tick();
  await h.pass();
  assert.deepEqual(h.typed, []);
  assert.ok(!h.keys.some((k) => k.includes('enter')));
  assert.equal(h.term.input, 'rm -rf build');
});

test('a line that did not come out as prompt + attach line is cleared, not run', async () => {
  const h = harness();
  // Something echoes into the line between the clear and our text: the attach line never shows after a bare prompt.
  const send = h.w['deps'].herdr.sendText;
  h.w['deps'].herdr.sendText = async (pane, text) => {
    h.term.screen[h.term.screen.length - 1] += ' stray';
    h.term.input = 'stray';
    await send(pane, text);
  };
  await h.w.tick();
  await h.pass();
  assert.ok(!h.keys.some((k) => k.includes('enter')));
  assert.deepEqual(h.keys.at(-1), ['ctrl+u']);
});

test('a pane with no prompt known anywhere reattaches at its first drop', async () => {
  const h = harness();
  await h.w.tick();
  await h.pass();
  assert.deepEqual(h.typed, [h.line]);
  await h.pass();
  assert.equal(h.w.link(PANE), null);
});

test('after the attempts are used up the pane is retried every slowRetryMs, and a paused box gives a fresh set', async () => {
  const h = harness({ attachWorks: false, maxAttempts: 2, backoffMs: [1000], slowRetryMs: 600_000 });
  for (let i = 0; i < 12; i++) await h.pass(31_000);
  assert.equal(h.typed.length, 2);
  assert.equal(h.w.link(PANE)?.state, 'detached');
  // Ten minutes on, one more try without a click.
  await h.pass(600_000);
  await h.pass(31_000);
  assert.equal(h.typed.length, 3);
  // The box pauses and runs again: a fresh set of attempts.
  h.p.boxes.get(BOX)!.state = 'paused';
  await h.pass(31_000);
  assert.equal(h.w.attempts(PANE), 0);
  h.p.boxes.get(BOX)!.state = 'running';
  for (let i = 0; i < 6; i++) await h.pass(31_000);
  assert.equal(h.typed.length, 5);
});

test('the box paused between the look and the keystrokes: nothing is typed', async () => {
  const h = harness();
  await h.w.tick();
  h.p.boxes.get(BOX)!.state = 'paused';
  // The cached list still says running; the fresh one asked before typing does not.
  await h.pass();
  assert.deepEqual(h.typed, []);
  await h.pass(31_000);
  assert.equal(h.w.link(PANE)?.state, 'paused');
});

test('a tab being opened (a stamped shell, no attach line yet) is not called a drop; herdr without a snapshot forgets nothing', async () => {
  let panes: { paneId: string; boxId: string }[] | null = [{ paneId: PANE, boxId: BOX }];
  const h = harness({ panes: () => panes });
  h.term.screen = [PROMPT];
  for (let i = 0; i < 5; i++) await h.pass();
  assert.equal(h.w.link(PANE), null);
  assert.deepEqual(h.typed, []);
  // Past the grace it is a tab at a shell with no drop on screen: yours, Reconnect offered.
  for (let i = 0; i < 10; i++) await h.pass();
  assert.equal(h.w.link(PANE)?.state, 'detached');
  // No snapshot for a while: the link stays as it was.
  panes = null;
  for (let i = 0; i < 3; i++) await h.pass();
  assert.equal(h.w.link(PANE)?.state, 'detached');
  await assert.rejects(h.w.reconnect(PANE), (e: ReattachError) => e.status === 404);
});

test('Reconnect pressed twice: the second is refused while the first attach line is connecting', async () => {
  const h = harness({ attachWorks: false });
  h.term.info = shellInfo();
  h.term.screen = [`${PROMPT} ls`, 'README.md', PROMPT];
  await h.w.reconnect(PANE);
  await assert.rejects(h.w.reconnect(PANE), (e: ReattachError) => e.status === 409 && /already reconnecting/.test(e.message));
  assert.deepEqual(h.typed, [h.line]);
});

test('something is running in the dropped tab: never typed into, and Reconnect refuses', async () => {
  const h = harness();
  h.term.info = vimInfo();
  for (let i = 0; i < 5; i++) await h.pass();
  assert.deepEqual(h.typed, []);
  assert.deepEqual(h.keys, []);
  assert.equal(h.w.link(PANE)?.state, 'detached');
  await assert.rejects(h.w.reconnect(PANE), (e: ReattachError) => e.status === 409 && /running/.test(e.message));
  assert.deepEqual(h.typed, []);
  assert.deepEqual(h.keys, []);
});

test('the foreground changed between the look and the keystrokes: nothing is typed', async () => {
  const h = harness();
  await h.w.tick();
  // The second pass reads the shell, then (before typing) you start vim.
  let reads = 0;
  const calls = { processInfo: async () => (++reads >= 2 ? vimInfo() : shellInfo()) };
  Object.assign((h.w as unknown as { deps: { herdr: object } }).deps.herdr, calls);
  await h.pass();
  assert.deepEqual(h.typed, []);
});

test('attach keeps failing: the retries back off and stop at the cap, then Reconnect is offered', async () => {
  const h = harness({ attachWorks: false });
  const at: number[] = [];
  let t = 0;
  // 20 minutes of 5 s passes (the slow retry, every 30 minutes, is for another test).
  for (let i = 0; i < 240; i++) {
    const before = h.typed.length;
    await h.pass();
    t += 5000;
    if (h.typed.length > before) at.push(t);
  }
  assert.equal(h.typed.length, DEFAULT_MAX_ATTEMPTS);
  assert.ok(h.typed.every((x) => x === h.line));
  // Each gap is at least its backoff step: 15 s, 30 s, 60 s, 120 s, 300 s.
  const gaps = at.slice(1).map((x, i) => x - at[i]!);
  assert.deepEqual(gaps.length, DEFAULT_MAX_ATTEMPTS - 1);
  gaps.forEach((g, i) => assert.ok(g >= DEFAULT_BACKOFF_MS[i]!, `gap ${i} was ${g} ms`));
  const link = h.w.link(PANE)!;
  assert.equal(link.state, 'detached');
  assert.equal(link.canReconnect, true);
  assert.match(link.detail, /failed 6 times/);
  // Reconnect starts the count over.
  await h.w.reconnect(PANE);
  assert.equal(h.typed.length, DEFAULT_MAX_ATTEMPTS + 1);
  assert.equal(h.w.attempts(PANE), 1);
});

test('a box that keeps dropping is retried up to the cap; a tab that stays attached starts the count over', async () => {
  const h = harness({ backoffMs: [5000], maxAttempts: 3 });
  // Attach works, and the session drops again a few seconds later, every time.
  for (let i = 0; i < 40; i++) {
    await h.pass();
    if (foreground(h.term.info, BOX) === 'attached') {
      await h.pass();
      h.drop();
    }
  }
  assert.equal(h.typed.length, 3);
  assert.equal(h.w.link(PANE)?.state, 'detached');
  // Reconnect, and this time it holds for ten minutes: the next drop gets the full number of attempts again.
  await h.w.reconnect(PANE);
  for (let i = 0; i < 130; i++) await h.pass();
  assert.equal(h.w.attempts(PANE), 0);
  assert.equal(h.w.link(PANE), null);
  h.drop();
  await h.pass();
  await h.pass();
  assert.equal(h.typed.length, 5);
});

test('reconnect on a pane that is not a mirror tab is refused', async () => {
  const h = harness();
  await assert.rejects(h.w.reconnect('w1:p1'), (e: ReattachError) => e.status === 404);
  assert.deepEqual(h.typed, []);
});

test('the attach line: fixed options, keepalives, and nothing but the box id varies', () => {
  const argv = new InstaboxProvider().attachArgv('m_abc123', ATTACH_COMMAND);
  const opts = argv.slice(argv.indexOf('--') + 1);
  assert.deepEqual(opts, ['-t', '-o', 'ForwardAgent=no', '-o', 'ClearAllForwardings=yes', '-o', 'ServerAliveInterval=15', '-o', 'ServerAliveCountMax=8', 'tmux', 'new-session', '-A', '-s', 'agent']);
  assert.deepEqual(argv.slice(argv.indexOf('--') - 2, argv.indexOf('--')), ['ssh', 'm_abc123']);
  // A box id that isn't one never reaches a shell line.
  assert.throws(() => new InstaboxProvider().attachArgv('x; rm -rf ~', ATTACH_COMMAND));
});

test('mirrorPanes: every pane stamped as a cloud runner with a box, and no other', () => {
  const panes = [
    { pane_id: 'w1:p1', tokens: { shephrd_runner: 'cloud', shephrd_box: 'box-1', shephrd_parent: 'w1' } },
    { pane_id: 'w1:p2', tokens: { shephrd_runner: 'cloud', shephrd_box: 'box-2', fleet_parent: 'w1:p1' } },
    { pane_id: 'w1:p3', tokens: { shephrd_parent: 'w1' } },
    { pane_id: 'w1:p4', tokens: { shephrd_runner: 'cloud' } },
    { pane_id: 'w1:p5' },
  ];
  assert.deepEqual(mirrorPanes({ panes } as never), [
    { paneId: 'w1:p1', boxId: 'box-1' },
    { paneId: 'w1:p2', boxId: 'box-2' },
  ]);
  assert.deepEqual(mirrorPanes(null), []);
});

test('the Session card: paused or deleted box and Reconnect, instead of "waiting for input"', () => {
  const o = (state: 'reconnecting' | 'paused' | 'deleted' | 'detached', needsYou: boolean) =>
    ({ id: 'w1:t9', name: 'Load guard', leadPaneId: PANE, needsYou, session: { requestId: 'req_1', cloud: { box: BOX, provider: 'instabox', link: { state, detail: `The box is ${state}.`, canReconnect: state === 'detached', since: 5 } } } }) as unknown as Orchestrator;
  assert.equal(screenIsStale(o('reconnecting', true)), true);
  assert.equal(screenIsStale({ session: { cloud: { box: BOX, provider: 'instabox' } } } as unknown as Orchestrator), false);
  // Being put back: no card.
  assert.equal(cloudLinkCard('w1', o('reconnecting', true)), null);
  // An idle Session's box pauses by design: a card only when it was waiting on you.
  assert.equal(cloudLinkCard('w1', o('paused', false)), null);
  const paused = cloudLinkCard('w1', o('paused', true))!;
  assert.equal(paused.title, 'Load guard: Cloud box paused');
  assert.equal(paused.summary, 'The box is paused.');
  assert.deepEqual([paused.kind, paused.actions, paused.options], ['blocked', ['open'], []]);
  assert.equal(cloudLinkCard('w1', o('deleted', false))!.title, 'Load guard: Cloud box deleted');
  const detached = cloudLinkCard('w1', o('detached', false))!;
  assert.deepEqual(detached.actions, ['answer', 'open']);
  assert.deepEqual(detached.options.map((x) => x.label), ['Reconnect']);
  assert.equal(detached.paneId, PANE);
});

// The 2026-12-05 drop (w1:p35): the SSH cert expired, the gateway cut the session, and the remote tmux's mouse mode was
// left on in the local terminal, so every mouse move typed a report (`65;60;20M`) at the bare prompt.
const MOUSE_JUNK = '65;60;20M65;61;20M65;61;21M35;62;21M35;63;22M';

test('a drop whose prompt line is full of mouse-report junk is still reattached, with mouse tracking reset first', async () => {
  const h = harness();
  h.term.screen[h.term.screen.length - 1] = `${PROMPT_FAILED} ${MOUSE_JUNK}`;
  h.term.input = MOUSE_JUNK;
  await h.w.tick();
  assert.equal(h.w.link(PANE)?.state, 'reconnecting');
  await h.pass();
  // Junk keeps arriving between looks: the screen still settles once it is stripped.
  assert.deepEqual(h.typed, [h.line]);
  // The junk was cleared before the line went in, so the shell ran exactly the attach line.
  assert.deepEqual(h.keys, [['ctrl+c'], ['ctrl+c'], ['enter']]);
  await h.pass();
  assert.equal(h.w.link(PANE), null);
  // The attach line resets the terminal's mouse and paste modes before ssh starts.
  for (const mode of ['1000', '1002', '1003', '1006']) assert.ok(h.line.includes(`?${mode}l`), mode);
  assert.match(h.line, /instabox|fake-ssh/);
});

test('mouse junk that keeps changing does not hand the tab to the user', async () => {
  const h = harness();
  const at = h.term.screen.length - 1;
  for (let i = 0; i < 3; i++) {
    h.term.screen[at] = `${PROMPT_FAILED} ${MOUSE_JUNK.slice(0, 8 + i * 4)}`;
    await h.pass(1000);
  }
  assert.notEqual(h.w.link(PANE)?.state, 'detached');
});

test('text a person left on the prompt line is cleared before the attach line, never typed over', async () => {
  const h = harness();
  h.term.screen[h.term.screen.length - 1] = `${PROMPT_FAILED} ls -la`;
  h.term.input = 'ls -la';
  await h.w.tick();
  await h.pass(61_000);
  assert.deepEqual(h.typed, [h.line]);
  assert.deepEqual(h.keys, [['ctrl+c'], ['ctrl+c'], ['enter']]);
});
