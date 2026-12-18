import assert from 'node:assert/strict';
import { test } from 'node:test';
import { clearCloudLinkCards } from '../workspace-agent/attention.ts';
import { db } from '../store/db.ts';
import type { Orchestrator } from '@shephrd/shared';
import type { PaneProcessInfo } from '../herdr/client.ts';
import { InstaboxProvider } from './instabox.ts';
import { screenIsStale } from './link-card.ts';
import { ATTACH_COMMAND } from './prework.ts';
import { FakeProvider } from './provider.ts';
import { parseCpuTime, parseProcStat, parseRusageOut } from './cpu.ts';
import { spawnSync } from 'node:child_process';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { DEFAULT_BACKOFF_MS, type MirrorEscalation, MirrorReattach, RESET_AFTER, ReattachError, foreground, readDrop, screenLines } from './reattach.ts';
import { RESET_TERMINAL_MODES, attachLine, mirrorPanes } from './session.ts';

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
function harness(opts: { attachWorks?: boolean | (() => boolean); backoffMs?: number[]; escalateAfterMs?: number; panes?: () => { paneId: string; boxId: string }[] | null; stuck?: boolean; cpu?: (pid: number, nowMs: number) => number | null; onSignal?: (pid: number, sig: string) => void } = {}) {
  const p = new FakeProvider();
  p.boxes.set(BOX, { id: BOX, name: 'shephrd-r1', state: 'running', meta: { shephrd: '1' } });
  const line = attachLine(p, BOX);
  const term = { info: shellInfo(), screen: [...DROP_SCREEN], input: '' };
  const typed: string[] = [];
  const keys: string[][] = [];
  const changes: string[] = [];
  const attached: string[] = [];
  const escalations: MirrorEscalation[] = [];
  const signals: [number, string][] = [];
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
    cpuSeconds: opts.cpu ? async (pid) => opts.cpu!(pid, now) : undefined,
    signal: (pid, sig) => {
      signals.push([pid, sig]);
      opts.onSignal?.(pid, sig);
      return true;
    },
    escalateAfterMs: opts.escalateAfterMs,
    onEscalate: (e) => void escalations.push(e),
    openGraceMs: 60_000,
    onChange: (pane) => void changes.push(pane),
    onAttached: (pane) => void attached.push(pane),
    now: () => now,
    backoffMs: opts.backoffMs,
  });
  return {
    p,
    w,
    term,
    typed,
    keys,
    changes,
    attached,
    escalations,
    signals,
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
  assert.equal(h.w.link(PANE)?.attempt, 0, 'no attempt made yet');
  await h.pass();
  assert.deepEqual(h.typed, [h.line]);
  // The link carries the progress the app shows: attempts made, and when the next one is due.
  assert.equal(h.w.link(PANE)?.attempt, 1);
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

test('text or a command left in the dropped tab: said plainly, then cleared and reattached after the grace, with a real attempt count', async () => {
  const h = harness();
  h.term.screen.push('README.md  server', PROMPT);
  h.term.screen[DROP_SCREEN.length - 1] = `${PROMPT_FAILED} ls`;
  // Inside the grace nothing is typed: you may still be typing. The link says what will happen, and when.
  for (let i = 0; i < 20; i++) await h.pass();
  assert.deepEqual(h.typed, []);
  assert.deepEqual(h.keys, []);
  const link = h.w.link(PANE)!;
  assert.equal(link.state, 'detached');
  assert.equal(link.canReconnect, true);
  assert.match(link.detail, /left it alone/);
  assert.match(link.detail, /will clear the line and reconnect at \d\d:\d\d \(attempt 1\)/);
  assert.equal(h.w.attempts(PANE), 0);
  // Past the grace it goes through the same safe attach: cleared first, the fixed line, one attempt counted.
  for (let i = 0; i < 16; i++) await h.pass();
  assert.deepEqual(h.typed, [h.line]);
  assert.deepEqual(h.keys, [['ctrl+c'], ['ctrl+c'], ['enter']]);
  assert.equal(h.w.attempts(PANE), 1);
  await h.pass();
  assert.equal(h.w.link(PANE), null);
  assert.deepEqual(await h.w.reconnect(PANE), { ok: true, already: true });
});

test('a detached tab that keeps failing is retried on the backoff, and its escalation reports real attempts', async () => {
  const h = harness({ attachWorks: false, escalateAfterMs: 900_000 });
  h.term.screen.push('README.md  server', PROMPT);
  h.term.screen[DROP_SCREEN.length - 1] = `${PROMPT_FAILED} ls`;
  for (let i = 0; i < 200; i++) await h.pass();
  assert.ok(h.w.attempts(PANE) >= 3, `attempts ${h.w.attempts(PANE)}`);
  assert.equal(h.escalations.length, 1);
  assert.doesNotMatch(h.escalations[0]!.detail, / 0 reattach attempts/);
  assert.ok(h.escalations[0]!.attempts >= 1);
});

test('a tab running something is never typed into, however long it is down, and says so', async () => {
  const h = harness();
  h.term.info = vimInfo();
  for (let i = 0; i < 300; i++) await h.pass();
  assert.deepEqual(h.typed, []);
  assert.deepEqual(h.keys, []);
  assert.equal(h.w.link(PANE)!.state, 'detached');
  assert.match(h.w.link(PANE)!.detail, /will not type into it/);
  // The escalation names why there is no attempt.
  assert.match(h.escalations[0]!.detail, /0 reattach attempts\. No attempt yet: something else is running/);
  await assert.rejects(h.w.reconnect(PANE), ReattachError);
});

test('a pane herdr cannot classify is escalated instead of staying silent', async () => {
  const h = harness();
  h.term.info = { pane_id: PANE, shell_pid: null, foreground_processes: [] } as unknown as PaneProcessInfo;
  for (let i = 0; i < 200; i++) await h.pass();
  assert.equal(h.escalations.length, 1);
  assert.match(h.escalations[0]!.detail, /can't tell what the tab is running/);
});

test('one hung herdr call does not hold the pass, or the other tabs, forever', async () => {
  const h = harness({ panes: () => [{ paneId: 'w1:p1', boxId: 'other' }, { paneId: PANE, boxId: BOX }] });
  const real = h.w as unknown as { deps: { herdr: { processInfo: (id: string) => Promise<PaneProcessInfo> }; paneTimeoutMs?: number } };
  const ok = real.deps.herdr.processInfo;
  real.deps.herdr.processInfo = (id) => (id === 'w1:p1' ? new Promise(() => {}) : ok(id));
  real.deps.paneTimeoutMs = 20;
  for (let i = 0; i < 4; i++) await h.pass();
  assert.deepEqual(h.typed, [h.line]);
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

test('a line that was refused is retried after the short backoff, and never turns the tab detached', async () => {
  const h = harness({ attachWorks: true });
  let stray = true;
  const send = h.w['deps'].herdr.sendText;
  h.w['deps'].herdr.sendText = async (pane, text) => {
    if (stray) {
      h.term.screen[h.term.screen.length - 1] += ' stray';
      h.term.input = 'stray';
    }
    await send(pane, text);
  };
  await h.w.tick();
  await h.pass();
  // First attempt cleared its line; the redrawn prompts are one prompt, so the next pass still reads a safe drop.
  assert.ok(!h.keys.some((k) => k.includes('enter')));
  assert.equal(h.w.attempts(PANE), 1);
  stray = false;
  await h.pass(5000); // settle
  await h.pass(5000);
  await h.pass(5000);
  assert.notEqual(h.w.link(PANE)?.state, 'detached');
  assert.equal(h.w.attempts(PANE), 2);
  assert.equal(h.term.info.foreground_processes?.[0]?.name, 'ssh');
});

test('a custom prompt (clock, own glyphs) reattaches: the echoed attach line after a prompt is enough', async () => {
  const h = harness();
  const custom = 'user@dev-mac ~/code/shephrd (main *) [12:01:07] ❯';
  h.term.screen[h.term.screen.length - 1] = custom;
  const keys = h.w['deps'].herdr.sendKeys;
  // The clock ticks: every redrawn prompt differs from the one before it in digits.
  let n = 0;
  h.w['deps'].herdr.sendKeys = async (pane, k) => {
    await keys(pane, k);
    if (k.includes('ctrl+c')) h.term.screen[h.term.screen.length - 1] = custom;
    n++;
  };
  await h.w.tick();
  await h.pass();
  assert.deepEqual(h.typed, [h.line]);
  assert.ok(h.keys.some((k) => k.includes('enter')));
  assert.ok(n >= 2);
});

test('the default backoff starts at 5 s and climbs to 2 min, without ever stalling for 15 minutes', async () => {
  const h = harness({ attachWorks: false });
  const at: number[] = [];
  let last = 0;
  for (let i = 0; i < 1000 && at.length < 8; i++) {
    await h.pass(1000);
    if (h.typed.length > last) {
      last = h.typed.length;
      at.push(i);
    }
  }
  assert.equal(at.length, 8, `typed ${at.length}`);
  const gaps = at.slice(1).map((v, i) => v - at[i]!);
  assert.deepEqual(DEFAULT_BACKOFF_MS, [5000, 15_000, 30_000, 60_000, 120_000]);
  // Each gap is the backoff plus at most the settle (4 s) and a pass; the last step repeats.
  gaps.forEach((g, i) => {
    const want = DEFAULT_BACKOFF_MS[Math.min(i, 4)]! / 1000 - 1;
    assert.ok(g >= want && g <= want + 8, `gap ${i}: ${g}s vs ${want}s`);
  });
  assert.equal(h.w.link(PANE)?.state, 'reconnecting');
});

test('a pane with no prompt known anywhere reattaches at its first drop', async () => {
  const h = harness();
  await h.w.tick();
  await h.pass();
  assert.deepEqual(h.typed, [h.line]);
  await h.pass();
  assert.equal(h.w.link(PANE), null);
});

test('a failing attach is retried without end, escalated once per episode after 15 minutes, and a paused box starts a new episode', async () => {
  const h = harness({ attachWorks: false, backoffMs: [1000, 60_000] });
  for (let i = 0; i < 40; i++) await h.pass(31_000);
  // Never given up and never `detached`: an attempt at every backoff step for as long as the box runs.
  assert.equal(h.w.link(PANE)?.state, 'reconnecting');
  assert.ok(h.typed.length > 10, `typed ${h.typed.length}`);
  // 40 passes of 31 s are 20 minutes: one report, however long it goes on.
  assert.equal(h.escalations.length, 1);
  assert.equal(h.escalations[0]!.kind, 'stuck');
  assert.match(h.escalations[0]!.detail, /Down for \d+ min/);
  for (let i = 0; i < 40; i++) await h.pass(31_000);
  assert.equal(h.escalations.length, 1);
  h.p.boxes.get(BOX)!.state = 'paused';
  await h.pass(31_000);
  assert.equal(h.w.attempts(PANE), 0);
  h.p.boxes.get(BOX)!.state = 'running';
  for (let i = 0; i < 40; i++) await h.pass(31_000);
  assert.equal(h.escalations.length, 2);
});

test('a drop that heals is never reported; a deleted box is reported once', async () => {
  const h = harness();
  for (let i = 0; i < 4; i++) await h.pass();
  assert.equal(h.w.link(PANE), null);
  assert.equal(h.escalations.length, 0);
  h.p.boxes.delete(BOX);
  h.drop();
  for (let i = 0; i < 6; i++) await h.pass(31_000);
  assert.equal(h.w.link(PANE)?.state, 'deleted');
  assert.deepEqual(h.escalations.map((e) => e.kind), ['deleted']);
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

test('attach keeps failing: the retries back off to the last step and keep going, with no Reconnect needed', async () => {
  const h = harness({ attachWorks: false });
  const at: number[] = [];
  let t = 0;
  for (let i = 0; i < 480; i++) {
    const before = h.typed.length;
    await h.pass();
    t += 5000;
    if (h.typed.length > before) at.push(t);
  }
  assert.ok(h.typed.length > DEFAULT_BACKOFF_MS.length + 2);
  assert.ok(h.typed.every((x) => x === h.line));
  // Each gap is at least its backoff step: 15 s, 30 s, 60 s, 120 s, 300 s, then 300 s again.
  const gaps = at.slice(1).map((x, i) => x - at[i]!);
  gaps.forEach((g, i) => assert.ok(g >= DEFAULT_BACKOFF_MS[Math.min(i, DEFAULT_BACKOFF_MS.length - 1)]!, `gap ${i} was ${g} ms`));
  assert.equal(h.w.link(PANE)?.state, 'reconnecting');
});

test('a box that keeps dropping is retried on the slow backoff; a tab that stays attached starts the count over', async () => {
  const h = harness({ backoffMs: [5000] });
  // Attach works, and the session drops again a few seconds later, every time.
  for (let i = 0; i < 40; i++) {
    await h.pass();
    if (foreground(h.term.info, BOX) === 'attached') {
      await h.pass();
      h.drop();
    }
  }
  assert.ok(h.typed.length > 3);
  assert.notEqual(h.w.link(PANE)?.state, 'detached');
  // Now it holds for ten minutes: the count starts over.
  for (let i = 0; i < 6 && foreground(h.term.info, BOX) !== 'attached'; i++) await h.pass();
  for (let i = 0; i < 130; i++) await h.pass();
  assert.equal(h.w.attempts(PANE), 0);
  assert.equal(h.w.link(PANE), null);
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

test('a dropped tab stops reading its screen for prompts, and has no card function of its own', async () => {
  const o = (state: 'reconnecting' | 'paused' | 'deleted' | 'detached') =>
    ({ id: 'w1:t9', name: 'Load guard', leadPaneId: PANE, session: { requestId: 'req_1', cloud: { box: BOX, provider: 'instabox', link: { state, detail: `The box is ${state}.`, canReconnect: state === 'detached', since: 5 } } } }) as unknown as Orchestrator;
  for (const state of ['reconnecting', 'paused', 'deleted', 'detached'] as const) assert.equal(screenIsStale(o(state)), true);
  assert.equal(screenIsStale({ session: { cloud: { box: BOX, provider: 'instabox' } } } as unknown as Orchestrator), false);
  // `detached` and `deleted` can no longer become a "Needs you" card: the module exports no way to build one.
  assert.deepEqual(Object.keys(await import('./link-card.ts')), ['screenIsStale']);
});

test("an old build's stored cloud-link cards are cleared on upgrade; other cards stay", () => {
  const tables = ['attention_done', 'attention_dismissed', 'attention_settled'];
  const put = (t: string, id: string) =>
    t === 'attention_dismissed' ? db.prepare(`INSERT OR REPLACE INTO ${t} (id, fingerprint, at) VALUES (?, 'x', 1)`).run(id) : db.prepare(`INSERT OR REPLACE INTO ${t} (id, workspace_id, json, at) VALUES (?, 'w1', '{}', 1)`).run(id);
  for (const t of tables) {
    put(t, 'cloud-link:w1:p3:detached');
    put(t, 'approval:keep');
  }
  assert.equal(clearCloudLinkCards(), 3);
  for (const t of tables) {
    assert.deepEqual(db.prepare(`SELECT id FROM ${t} WHERE id IN ('cloud-link:w1:p3:detached', 'approval:keep')`).all().map((r) => ({ ...r })), [{ id: 'approval:keep' }]);
    db.prepare(`DELETE FROM ${t} WHERE id = 'approval:keep'`).run();
  }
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

// ---- CPU watchdog --------------------------------------------------------------------------------------------------

/** A shell that burns `share` of a CPU (cumulative seconds grow with the fake clock). */
const burning = (share: number) => (pid: number, nowMs: number) => (pid === SHELL_PID ? (nowMs / 1000) * share : 0);

test('a tab whose shell burns CPU for minutes is held detached, never typed into, and logs once', async () => {
  const h = harness({ cpu: burning(0.62), attachWorks: false });
  const logs: string[] = [];
  const err = console.error;
  console.error = (...a: unknown[]) => void logs.push(a.join(' '));
  let before = 0;
  try {
    for (let i = 0; i < 8; i++) await h.pass(30_000);
    before = h.typed.length;
    for (let i = 0; i < 20; i++) await h.pass(30_000);
  } finally {
    console.error = err;
  }
  assert.equal(h.w.link(PANE)?.state, 'detached');
  assert.match(h.w.link(PANE)!.detail, /CPU/);
  assert.equal(h.typed.length, before, 'nothing typed once it tripped');
  assert.equal(logs.filter((l) => /marked detached/.test(l)).length, 1);
  const keys = h.keys.length;
  await assert.rejects(h.w.reconnect(PANE), (e: ReattachError) => e.status === 409 && /CPU/.test(e.message));
  assert.equal(h.keys.length, keys);
});

test('a tab is not held before the window has passed, nor for CPU below the threshold', async () => {
  const early = harness({ cpu: burning(0.9) });
  for (let i = 0; i < 4; i++) await early.pass(30_000); // 2 min of heat: under the 3 min window
  assert.notEqual(early.w.link(PANE)?.detail?.includes('CPU'), true);
  const calm = harness({ cpu: burning(0.3) });
  for (let i = 0; i < 20; i++) await calm.pass(30_000);
  assert.ok(!calm.w.link(PANE)?.detail.includes('CPU'));
  assert.ok(calm.typed.length > 0, 'a calm tab is still reattached');
});

test('a held tab is released by the first cool sample and then reconnects as usual', async () => {
  let share = 0.9;
  let secs = 0;
  let last = 0;
  const h = harness({
    attachWorks: false,
    cpu: (pid, nowMs) => {
      if (pid !== SHELL_PID) return 0;
      secs += ((nowMs - last) / 1000) * share;
      last = nowMs;
      return secs;
    },
  });
  for (let i = 0; i < 12; i++) await h.pass(30_000);
  assert.match(h.w.link(PANE)?.detail ?? '', /CPU/);
  const held = h.typed.length;
  for (let i = 0; i < 4; i++) await h.pass(30_000);
  assert.equal(h.typed.length, held);
  share = 0.01;
  for (let i = 0; i < 6; i++) await h.pass(30_000);
  assert.ok(!h.w.link(PANE)?.detail.includes('CPU'));
  assert.ok(h.typed.length > held, 'reconnecting resumed');
});

test('a tab really attached (the same ssh in every sample) is never held or signalled, however hot its ssh', async () => {
  const h = harness({ cpu: (pid, nowMs) => (nowMs / 1000) * 5 });
  h.term.info = sshInfo();
  for (let i = 0; i < 30; i++) await h.pass(30_000);
  assert.equal(h.w.link(PANE), null);
  assert.deepEqual(h.signals, []);
  assert.deepEqual(h.escalations, []);
});

/** The incident: `while :; do instabox ssh …; done` at the prompt. Every look sees an ssh for this box, a new one each round. */
const loopInfo = (pid: number): PaneProcessInfo => ({ ...sshInfo(), foreground_process_group_id: pid, foreground_processes: [{ ...sshInfo().foreground_processes![0]!, pid }] });

test('regression: a reconnect loop (ssh in the foreground, a new one each round) at high CPU is detected, reported, stopped, and given up on at 10 min', async () => {
  let pid = 200_000;
  // The shell's CPU, reaped ssh children included, grows at 62% of a CPU, as in the incident.
  const h = harness({ cpu: (p, nowMs) => (p === SHELL_PID ? (nowMs / 1000) * 0.62 : 0.01), attachWorks: false });
  const logs: string[] = [];
  const err = console.error;
  console.error = (...a: unknown[]) => void logs.push(a.join(' '));
  const at = (ms: number) => ({ link: h.w.link(PANE), signals: h.signals.length, reports: h.escalations.length, ms });
  const trace: ReturnType<typeof at>[] = [];
  try {
    for (let i = 1; i <= 28; i++) {
      h.term.info = loopInfo(pid++); // what every 30 s look sees: an ssh for this box, never the same one
      await h.pass(30_000);
      trace.push(at(i * 30_000));
    }
  } finally {
    console.error = err;
  }
  // Not reset by the ssh in front: held at 3.5 min (the 3 min window from the first hot sample at 30 s).
  assert.equal(trace[5]!.link?.detail.includes('CPU') ?? false, false, 'not before the window');
  assert.match(trace[6]!.link?.detail ?? '', /CPU/, 'held at 3.5 min');
  assert.equal(h.w.link(PANE)?.state, 'detached');
  // Reported at once, then once more on giving up; never the generic report.
  assert.deepEqual(h.escalations.map((e) => e.kind), ['cpu', 'cpu']);
  assert.equal(trace[6]!.reports, 1, 'reported the moment it tripped');
  assert.match(h.escalations[0]!.detail, /SIGTERM to 200006 and SIGINT to the shell 68100/);
  assert.match(h.escalations[1]!.detail, /gave up/);
  assert.equal(trace[20]!.reports, 2, 'gave up at 10.5 min: 10 min after the heat began');
  // SIGTERM first, SIGKILL from 30 s on, the shell only ever SIGINTed, and nothing at all after giving up.
  assert.deepEqual(h.signals.slice(0, 2), [[200006, 'SIGTERM'], [SHELL_PID, 'SIGINT']]);
  assert.deepEqual(h.signals.slice(2, 4), [[200007, 'SIGKILL'], [SHELL_PID, 'SIGINT']]);
  assert.ok(h.signals.every(([p, sig]) => p !== SHELL_PID || sig === 'SIGINT'), 'the shell is never killed');
  assert.equal(trace[27]!.signals, trace[20]!.signals, 'nothing sent after giving up');
  assert.match(h.w.link(PANE)!.detail, /gave up/);
  assert.deepEqual(h.typed, [], 'never typed into');
  await assert.rejects(h.w.reconnect(PANE), (e: ReattachError) => e.status === 409 && /CPU/.test(e.message));
  assert.equal(logs.filter((l) => /marked detached/.test(l)).length, 1);
});

test('a reconnect loop that the signals stop is released, and the tab reconnects by itself', async () => {
  let pid = 300_000;
  let stopped = false;
  let secs = 0;
  let last = 0;
  const h = harness({
    cpu: (p, nowMs) => {
      if (p !== SHELL_PID) return 0;
      secs += ((nowMs - last) / 1000) * (stopped ? 0.01 : 0.9);
      last = nowMs;
      return secs;
    },
    // The SIGINT to the shell ends a loop run at the prompt: back at the bare prompt the drop left.
    onSignal: (p, sig) => {
      if (p === SHELL_PID && sig === 'SIGINT') stopped = true;
    },
  });
  for (let i = 0; i < 7; i++) {
    h.term.info = loopInfo(pid++);
    await h.pass(30_000);
  }
  assert.equal(h.escalations[0]?.kind, 'cpu');
  assert.ok(stopped);
  h.term.info = shellInfo();
  for (let i = 0; i < 6; i++) await h.pass(30_000);
  assert.ok(!h.w.link(PANE)?.detail.includes('CPU'), 'released');
  assert.ok(h.typed.length > 0, 'reconnecting resumed');
  assert.ok(h.signals.every(([, sig]) => sig !== 'SIGKILL'), 'no SIGKILL once it stopped');
});

test('a hot tab running a command (a typed retry loop) is held with the CPU message, not the generic one', async () => {
  const h = harness({ cpu: (pid, nowMs) => (pid === 90001 ? (nowMs / 1000) * 0.8 : 0) });
  h.term.info = vimInfo();
  for (let i = 0; i < 12; i++) await h.pass(30_000);
  assert.match(h.w.link(PANE)?.detail ?? '', /CPU/);
});

test('a pane that closed is forgotten, and a deleted box is never typed into', async () => {
  let open = true;
  const h = harness({ panes: () => (open ? [{ paneId: PANE, boxId: BOX }] : []) });
  await h.pass();
  open = false;
  await h.pass();
  assert.equal(h.w.link(PANE), null);
  h.p.boxes.delete(BOX);
  open = true;
  for (let i = 0; i < 10; i++) await h.pass(30_000);
  assert.deepEqual(h.typed, []);
  assert.equal(h.w.link(PANE)?.state, 'deleted');
});

test('parseProcStat reads own and reaped-children CPU, whatever the command name holds', () => {
  // pid (comm) state ppid pgrp session tty tpgid flags minflt cminflt majflt cmajflt utime stime cutime cstime …
  assert.equal(parseProcStat('4242 (a) b (c)) S 1 4242 4242 0 -1 4194560 100 0 0 0 150 50 400 3 20 0 1 0 1 0 0'), 6.03);
  assert.equal(parseProcStat('garbage'), null);
});

test('parseCpuTime reads macOS and Linux ps formats', () => {
  assert.equal(parseCpuTime('  0:03.45\n'), 3.45);
  assert.equal(parseCpuTime('12:03:04'), 43_384);
  assert.equal(parseCpuTime('1-00:00:10'), 86_410);
  assert.equal(parseCpuTime('00:00:05'), 5);
  assert.equal(parseCpuTime(''), null);
  assert.equal(parseCpuTime('abc'), null);
});

// ---- What a dropped tmux leaves on the screen (2026-12-15, wC:pX / wC:pT / wC:pW) ------------------------------------
// Screens read off the live panes. pX's mirror dropped with the remote tmux's scroll region and mouse tracking still
// on: its status row stayed pinned under every prompt, so Ctrl+C never left two identical prompts as the last lines and
// every attempt typed nothing (11+ in a row, Reconnect included). Its earlier attach line had mouse junk appended before
// Enter and opened tmux session `agent65`; the junk's leftovers ran as commands after the drop.

const STATUS_RIGHT = '"instabox-shephrd-req-" 00:41 16-Dec-26';
const STATUS_ROW = `[agent65] 0:bash*                                                               ${STATUS_RIGHT}`;
const PX_SCREEN = [
  'user@instabox-shephrd-req-5d352967:~$ Connection to ssh.instabox.sh closed by remote host.',
  'Connection to ssh.instabox.sh closed.',
  '60: command not found',
  '20M65: command not found',
  '60: command not found',
  '20M: command not found',
  `${PROMPT_FAILED} ^C`,
  `${PROMPT_FAILED} ^C`,
  PROMPT_FAILED,
];
/** herdr's two views of pX: `recent_unwrapped` has the status row as the last line; `visible` glues its right part onto the row above. */
const pinned = (screen: string[], layout: 'recent' | 'visible') =>
  layout === 'recent' ? [...screen, STATUS_ROW].join('\n') : [...screen.slice(0, -2), `${screen.at(-2)}                                   ${STATUS_RIGHT}`, screen.at(-1)].join('\n');

for (const layout of ['recent', 'visible'] as const) {
  test(`a tab with tmux's status row pinned under its prompt (${layout}) is reattached: the row is read past, the attach line typed once`, async () => {
    const h = harness();
    h.term.screen = [...PX_SCREEN];
    h.w['deps'].herdr.readScreen = async () => pinned(h.term.screen, layout);
    await h.w.tick();
    // The junk the drop ran is no command of the user's, but it reads as one: detached, retried after the grace.
    await h.pass(61_000);
    assert.equal(h.w.link(PANE)?.state, 'detached');
    assert.deepEqual(h.typed, []);
    await h.pass(61_000);
    assert.deepEqual(h.typed, [h.line]);
    assert.deepEqual(h.keys, [['ctrl+c'], ['ctrl+c'], ['enter']]);
    await h.pass();
    assert.equal(h.w.link(PANE), null);
  });
}

test('the status row is read past, but text left on the prompt above it still blocks typing', async () => {
  // A shell that ignores Ctrl+C with a command on its line: the row is gone from the reading, the difference is not.
  const h = harness({ stuck: true });
  h.term.screen = [...PX_SCREEN.slice(0, -1), `${PROMPT_FAILED} rm -rf build`];
  h.term.input = 'rm -rf build';
  h.w['deps'].herdr.readScreen = async () => pinned(h.term.screen, 'recent');
  await h.w.tick();
  await h.pass(61_000);
  await h.pass(61_000);
  assert.deepEqual(h.typed, []);
  assert.ok(!h.keys.some((k) => k.includes('enter')));
  assert.equal(h.term.input, 'rm -rf build');
  // Only the default tmux status shape is left out: a line of the user's that merely has a time in it is kept.
  assert.deepEqual(screenLines(`${PROMPT} echo "x" 00:41 16-Dec-26`), [`${PROMPT} echo "x" 00:41 16-Dec-26`]);
  assert.deepEqual(screenLines([PROMPT, STATUS_ROW].join('\n')), [PROMPT]);
});

/** Run a typed line in a real bash with the provider's ssh stubbed: what argv would ssh have got? No network. */
function sshArgvRun(ran: string): string {
  const dir = mkdtempSync(path.join(tmpdir(), 'fake-ssh-'));
  writeFileSync(path.join(dir, 'fake-ssh'), `#!/bin/sh\nprintf 'ARGV:%s\\n' "$*"\n`, { mode: 0o755 });
  const out = spawnSync('bash', ['--norc', '--noprofile', '-c', ran], { encoding: 'utf8', env: { ...process.env, PATH: `${dir}:${process.env.PATH}` } });
  rmSync(dir, { recursive: true, force: true });
  return /ARGV:(.*)/.exec(out.stdout)?.[1] ?? '';
}

test('mouse junk that lands between the echo and Enter can no longer rename the tmux session', async () => {
  const h = harness();
  // Before: the old line ended with the session name, so `65;60;20M…` made it `agent65` (and ran `60`, `20M` after).
  const before = `fake-ssh box tmux new-session -A -s agent`;
  assert.match(sshArgvRun(`${before}65;60;20M65;60;20M`), /new-session -A -s agent65$/);
  // After: the line ends with the terminal reset, so the junk lands on printf and the session stays `agent`.
  let ran = '';
  const keys = h.w['deps'].herdr.sendKeys;
  h.w['deps'].herdr.sendKeys = async (pane, k) => {
    if (k.includes('enter')) {
      h.term.input += '65;60;20M65;60;20M';
      ran = h.term.input;
    }
    await keys(pane, k);
  };
  await h.w.tick();
  await h.pass();
  assert.ok(ran.startsWith(h.line));
  assert.match(sshArgvRun(ran), /new-session -A -s agent$/);
  // And the reset runs after ssh too: the scroll region and mouse modes are put back the moment a drop happens.
  assert.ok(h.line.endsWith(`; ${RESET_TERMINAL_MODES}`));
  for (const mode of ['?1000l', '?1006l', '[r', '?1049l']) assert.ok(RESET_TERMINAL_MODES.includes(mode), mode);
});

test('a mirror on another tmux session than the agent\'s is stray: never typed into, and Reconnect says what to do', async () => {
  const strayInfo = (): PaneProcessInfo => ({ ...sshInfo(), foreground_processes: [{ ...sshInfo().foreground_processes![0]!, cmdline: sshInfo().foreground_processes![0]!.cmdline!.replace('-s agent', '-s agent65') }] });
  assert.equal(foreground(strayInfo(), BOX), 'stray');
  assert.equal(foreground(sshInfo(), BOX), 'attached');
  // A command line that names no session is read as before.
  assert.equal(foreground({ ...sshInfo(), foreground_processes: [{ pid: 85407, name: 'ssh', argv0: 'ssh', cmdline: `ssh ${BOX}@ssh.instabox.sh` }] }, BOX), 'attached');
  const h = harness();
  h.term.info = strayInfo();
  await h.w.tick();
  for (let i = 0; i < 5; i++) await h.pass(61_000);
  assert.equal(h.w.link(PANE)?.state, 'detached');
  assert.match(h.w.link(PANE)!.detail, /tmux session other than the agent's.*Type exit/);
  assert.deepEqual(h.typed, []);
  assert.deepEqual(h.keys, []);
  await assert.rejects(h.w.reconnect(PANE), (e: ReattachError) => e.status === 409 && /Type exit/.test(e.message));
  assert.deepEqual(h.keys, []);
});

test('a drop under the new attach line leaves a screen the reading takes as safe', () => {
  const p = new FakeProvider();
  const line = attachLine(p, BOX);
  // ssh's goodbye printed after our line ran, then the prompt (the trailing reset prints nothing).
  assert.equal(readDrop([`${PROMPT} ${line}`, 'Connection to ssh.instabox.sh closed by remote host.', 'Connection to ssh.instabox.sh closed.', PROMPT].join('\n'), line).safe, true);
  // Leaving tmux's alternate screen took ssh's goodbye with it: our line, then the prompt it was typed at.
  assert.equal(readDrop([`${PROMPT} ${line}`, PROMPT].join('\n'), line).safe, true);
});

test('mouse reports a narrow screen wrapped across rows are read as junk, not as lines someone typed', async () => {
  // pT / pW: herdr's `visible` view (recent_unwrapped was blank), reports split mid-way at the screen's edge.
  const wrapped = [`${PROMPT_FAILED} 65;60;20M65;60;20M64;6`, '0;20M64;60;20M65', ';60;20M65;60;20M'];
  assert.deepEqual(screenLines(wrapped.join('\n')), [PROMPT_FAILED]);
  const h = harness();
  h.term.screen = [...DROP_SCREEN.slice(0, 4), ...wrapped];
  h.term.input = '65;60;20M';
  await h.w.tick();
  assert.equal(h.w.link(PANE)?.state, 'reconnecting');
  await h.pass();
  assert.deepEqual(h.typed, [h.line]);
});

test('Reconnect tells the truth: a 409 when nothing could be typed, and the link is not set to reconnecting', async () => {
  const h = harness({ stuck: true });
  h.term.screen = [...DROP_SCREEN.slice(0, 4), `${PROMPT_FAILED} rm -rf build`];
  h.term.input = 'rm -rf build';
  await h.w.tick();
  const before = h.w.link(PANE)?.state;
  await assert.rejects(h.w.reconnect(PANE), (e: ReattachError) => e.status === 409 && /can't read the tab's prompt/.test(e.message));
  assert.deepEqual(h.typed, []);
  assert.equal(h.w.link(PANE)?.state, before);
  // A line that never echoes is refused as well, and cleared.
  const g = harness();
  g.w['deps'].herdr.sendText = async () => {};
  await assert.rejects(g.w.reconnect(PANE), (e: ReattachError) => e.status === 409 && /didn't come out/.test(e.message));
  assert.deepEqual(g.keys.at(-1), ['ctrl+u']);
});

test(`Reset tab is offered after ${RESET_AFTER} attempts in a row that typed nothing, and clears the screen before reconnecting`, async () => {
  const h = harness({ backoffMs: [5000] });
  h.term.screen = [...PX_SCREEN];
  // A pinned row of a shape the reading doesn't know: every attempt types nothing.
  const odd = '>> remote status 00:41 <<';
  let cleared = 0;
  h.w['deps'].herdr.readScreen = async () => [...h.term.screen, ...(cleared ? [] : [odd])].join('\n');
  h.w['deps'].herdr.clear = async () => {
    cleared++;
    h.term.screen = [PROMPT_FAILED];
  };
  await h.w.tick();
  await h.pass(61_000);
  await h.pass(61_000);
  for (let i = 1; i < RESET_AFTER; i++) {
    assert.equal(h.w.attempts(PANE), i);
    assert.notEqual(h.w.link(PANE)?.canReset, true, `not after ${i}`);
    // A detached tab's screen settles for the grace again after every attempt.
    await h.pass(61_000);
    await h.pass(61_000);
  }
  assert.equal(h.w.attempts(PANE), RESET_AFTER);
  assert.deepEqual(h.typed, []);
  assert.equal(h.w.link(PANE)?.canReset, true);
  assert.match(h.w.link(PANE)!.detail, /Reset tab/);
  // Reset tab refuses a tab running something, like Reconnect.
  h.term.info = vimInfo();
  await assert.rejects(h.w.reconnect(PANE, { fresh: true }), (e: ReattachError) => e.status === 409);
  assert.equal(cleared, 0);
  h.term.info = shellInfo();
  h.advance(11_000);
  assert.deepEqual(await h.w.reconnect(PANE, { fresh: true }), { ok: true, already: false });
  assert.equal(cleared, 1);
  assert.deepEqual(h.typed, [h.line]);
  await h.pass();
  assert.equal(h.w.link(PANE), null);
});

test('the next attempt is never due in the past right after one: the backoff runs from when it ended', async () => {
  const h = harness({ backoffMs: [5000] });
  // The echo never comes: `echoed` spends its tries (on the fake clock too) before the line is cleared.
  h.w['deps'].herdr.sendText = async () => void h.advance(3000);
  await h.w.tick();
  await h.pass();
  const link = h.w.link(PANE);
  assert.ok(link?.nextAt !== undefined && link.nextAt > 1_000_000 + 5000 + 3000, 'nextAt counts from the end of the attempt');
});

test('parseRusageOut sums the own and reaped-children seconds the macOS helper prints', () => {
  assert.equal(parseRusageOut('0.0031196249999999996 1.9271401249999998\n'), 0.0031196249999999996 + 1.9271401249999998);
  assert.equal(parseRusageOut('12 0'), 12);
  assert.equal(parseRusageOut('1e-05 2\n'), 2.00001);
  assert.equal(parseRusageOut(''), null);
  assert.equal(parseRusageOut('0:03.45'), null);
});

// A pane that is down with its box running must get an attempt, or say loudly why not (the 2026-12-16 20:13 drop of two
// Sessions' tabs: 0 attempts, no log lines, 15 min). Each silent wait path below is one that used to return without a word.
/** A pane that was attached and then dropped (so the open grace of a new tab doesn't apply). */
async function attachedThenDropped() {
  const h = harness();
  h.term.info = sshInfo();
  await h.pass();
  h.drop();
  return h;
}

function captureLog() {
  const lines: string[] = [];
  const real = console.error;
  console.error = (...a: unknown[]) => void lines.push(a.join(' '));
  return { lines, done: () => void (console.error = real) };
}

test('a blank screen no longer waits for ever: logged at once, a WARNING after a minute, a forced attempt at the deadline', async () => {
  const log = captureLog();
  try {
    const h = await attachedThenDropped();
    h.term.screen = [];
    for (let t = 0; t < 80_000; t += 5000) await h.pass();
    assert.equal(h.w.attempts(PANE), 0, 'still inside the deadline');
    assert.ok(log.lines.some((l) => l.includes(PANE) && /no attempt: waiting for the prompt: The tab is blank/.test(l)), log.lines.join('\n'));
    assert.ok(log.lines.some((l) => l.includes(`${PANE} (${BOX}): WARNING down`) && l.includes("0 attempts")), log.lines.join("\n"));
    for (let t = 0; t < 30_000; t += 5000) await h.pass();
    assert.ok(h.w.attempts(PANE) >= 1, 'forced attempt at the 90 s deadline');
    assert.ok(log.lines.some((l) => l.includes('forcing an attach attempt')));
    // Through the same gate as any retry: Ctrl+C twice drew two identical prompts, so the line was proven empty first.
    assert.deepEqual(h.typed, [h.line]);
    assert.deepEqual(h.keys.slice(0, 2), [['ctrl+c'], ['ctrl+c']]);
  } finally {
    log.done();
  }
});

test('a screen that never stops changing gets the attempt at the deadline, not never', async () => {
  const log = captureLog();
  try {
    const h = await attachedThenDropped();
    let n = 0;
    // A clock in the prompt: every read differs, so the tail never settles.
    h.w['deps'].herdr.readScreen = async () => [...DROP_SCREEN.slice(0, 4), `${PROMPT_FAILED} ${++n}`].join('\n');
    for (let t = 0; t < 80_000; t += 5000) await h.pass();
    assert.equal(h.w.attempts(PANE), 0);
    assert.ok(log.lines.some((l) => /no attempt: waiting for the screen to stop changing/.test(l)), log.lines.join('\n'));
    for (let t = 0; t < 30_000; t += 5000) await h.pass();
    assert.ok(h.w.attempts(PANE) >= 1);
  } finally {
    log.done();
  }
});

test('the attach line left unrun on the prompt is waited on, then cleared and retried at the deadline', async () => {
  const log = captureLog();
  try {
    const h = await attachedThenDropped();
    h.term.screen = [...DROP_SCREEN.slice(0, 4), `${PROMPT_FAILED} ${h.line}`];
    for (let t = 0; t < 120_000; t += 5000) await h.pass();
    assert.ok(log.lines.some((l) => /no attempt: waiting for the prompt: The attach command is still on the prompt line/.test(l)));
    assert.ok(h.w.attempts(PANE) >= 1);
  } finally {
    log.done();
  }
});

test('a failed screen read is said, never taken for a blank tab, and warns when nothing was tried for a minute', async () => {
  const log = captureLog();
  try {
    const h = await attachedThenDropped();
    h.w['deps'].herdr.readScreen = async () => {
      throw new Error('herdr: pane.read timed out');
    };
    for (let t = 0; t < 70_000; t += 5000) await h.pass();
    assert.equal(h.w.attempts(PANE), 0);
    assert.ok(log.lines.some((l) => /no attempt: herdr can't read the tab's screen/.test(l)));
    assert.ok(log.lines.some((l) => /WARNING down \d+ min with 0 attempts: herdr can't read/.test(l)));
    assert.equal(h.w.link(PANE)?.state, 'reconnecting');
  } finally {
    log.done();
  }
});

test('a box that is still starting says so, and a skip reason is written again at most once a minute', async () => {
  const log = captureLog();
  try {
    const h = harness();
    h.p.boxes.get(BOX)!.state = 'creating';
    for (let t = 0; t < 130_000; t += 5000) await h.pass(5000);
    assert.equal(h.w.attempts(PANE), 0);
    const mine = log.lines.filter((l) => l.includes(PANE) && /no attempt: the box is creating, not running yet|still no attempt: the box is creating/.test(l));
    assert.ok(mine.length >= 2 && mine.length <= 3, `rate-limited, got ${mine.length}`);
    assert.ok(log.lines.some((l) => l.includes('WARNING down')));
  } finally {
    log.done();
  }
});

test('the ordinary drop still reattaches inside the first backoff window, with no warning', async () => {
  const log = captureLog();
  try {
    const h = harness();
    await h.pass();
    await h.pass();
    assert.equal(h.w.attempts(PANE), 1);
    assert.ok(!log.lines.some((l) => l.includes('WARNING')));
  } finally {
    log.done();
  }
});

// The root cause of "the prompt can't be read" x5 and a failing Reset tab (wC:t2F): the terminal still had mouse tracking
// on, so every look at the pane found `65;60;20M…` on the prompt, and the reset that sat inside the attach line was typed
// into the same corrupted line. The mode is the terminal's, so the reset must go in as its own line before the prompt is read.
/** A mouse-tracking terminal: every read of the pane finds fresh reports on its last line, until a reset line turns tracking off. */
function mouseTerminal(h: ReturnType<typeof harness>, opts: { sticky?: boolean } = {}) {
  const log: string[] = [];
  const t = { mouse: true, resets: 0 };
  h.w['deps'].herdr.readScreen = async () => {
    if (t.mouse) h.term.screen[h.term.screen.length - 1] += MOUSE_JUNK;
    return h.term.screen.join('\n');
  };
  h.w['deps'].herdr.resetModes = async () => {
    t.resets++;
    log.push('reset');
    if (!opts.sticky) t.mouse = false;
    h.term.input = '';
    h.term.screen = [PROMPT_FAILED];
  };
  const sendText = h.w['deps'].herdr.sendText;
  h.w['deps'].herdr.sendText = async (pane, text) => {
    log.push('type');
    // A report lands in the middle of what is being typed: the echo never matches the line.
    await sendText(pane, t.mouse ? `${text.slice(0, 20)}65;60;20M${text.slice(20)}` : text);
  };
  const sendKeys = h.w['deps'].herdr.sendKeys;
  h.w['deps'].herdr.sendKeys = async (pane, k) => {
    await sendKeys(pane, k);
    // A report cut off by a redraw sits on the fresh prompt: not whole, so it isn't stripped, and the prompt can't be read.
    if (t.mouse && k.includes('ctrl+c')) h.term.screen[h.term.screen.length - 1] += ' 65;6';
  };
  return { t, log };
}

test('mouse tracking left on: the modes are reset on their own line first, then the attach line goes in once', async () => {
  const h = harness();
  const m = mouseTerminal(h);
  await h.w.tick();
  await h.pass();
  assert.equal(m.t.resets, 1);
  assert.deepEqual(h.typed, [h.line]);
  assert.deepEqual(m.log, ['reset', 'type']);
  assert.ok(h.keys.some((k) => k.includes('enter')));
  assert.equal(h.w.link(PANE)?.state ?? 'reconnecting', 'reconnecting');
});

test('without the reset, mouse junk on the prompt types nothing, as before (the bug)', async () => {
  const h = harness();
  mouseTerminal(h);
  delete h.w['deps'].herdr.resetModes;
  for (let i = 0; i < 3; i++) await h.pass(61_000);
  assert.deepEqual(h.typed, []);
  assert.ok(!h.keys.some((k) => k.includes('enter')));
});

test('a reset the terminal ignores is tried twice, then nothing is typed and Enter is never pressed', async () => {
  const h = harness();
  const m = mouseTerminal(h, { sticky: true });
  await h.w.tick();
  await h.pass();
  assert.equal(m.t.resets, 2);
  assert.deepEqual(h.typed, []);
  assert.ok(!h.keys.some((k) => k.includes('enter')));
});

test('Reset tab: the screen is cleared, the modes are reset, then the prompt is read and the attach line typed', async () => {
  const h = harness();
  const m = mouseTerminal(h);
  const clear = async () => void m.log.push('clear');
  h.w['deps'].herdr.clear = clear;
  assert.deepEqual(await h.w.reconnect(PANE, { fresh: true }), { ok: true, already: false });
  assert.deepEqual(m.log, ['clear', 'reset', 'type']);
  assert.deepEqual(h.typed, [h.line]);
});

test('a healthy drop types no reset line: nothing extra goes into a clean prompt', async () => {
  const h = harness();
  let resets = 0;
  h.w['deps'].herdr.resetModes = async () => void resets++;
  await h.w.tick();
  await h.pass();
  assert.equal(resets, 0);
  assert.deepEqual(h.typed, [h.line]);
});

test('nothing is reset or typed while the tab is not at its shell', async () => {
  const h = harness();
  let resets = 0;
  h.w['deps'].herdr.resetModes = async () => void resets++;
  h.term.info = vimInfo();
  await assert.rejects(h.w.reconnect(PANE, { fresh: true }), (e: ReattachError) => e.status === 409);
  await h.pass(61_000);
  assert.equal(resets, 0);
  assert.deepEqual(h.typed, []);
});

test('the wrapper runs the trailing reset even when ssh dies of Ctrl+C, and the line ends with a reset', () => {
  const dir = mkdtempSync(path.join(tmpdir(), 'fake-ssh-'));
  writeFileSync(path.join(dir, 'fake-ssh'), '#!/bin/sh\nkill -INT $$\nsleep 5\n', { mode: 0o755 });
  const line = attachLine(new FakeProvider(), BOX);
  const out = spawnSync('bash', ['--norc', '--noprofile', '-c', line], { encoding: 'utf8', env: { ...process.env, PATH: `${dir}:${process.env.PATH}` } });
  rmSync(dir, { recursive: true, force: true });
  // Reset before ssh, inside the wrapper after it (it survives SIGINT: `trap : INT`), and once more at the very end.
  assert.equal(out.stdout.split('\x1b[?1000l').length - 1, 3);
  assert.ok(line.endsWith(`; ${RESET_TERMINAL_MODES}`));
  assert.match(line, /trap : INT/);
});
