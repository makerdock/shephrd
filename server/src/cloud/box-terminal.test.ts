import { after, before, beforeEach, describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import type { CloudLink } from '@shephrd/shared';
import { PromptChanged, answerPrompt } from '../prompts/answer.ts';
import { PromptParser } from '../prompts/parse.ts';
import { ScreenPromptError, StuckPrompts } from '../prompts/stuck.ts';
import { BOX_MAX_BYTES, MAX_READS_PER_MIN, MIRROR_BOX_EVERY, MIRROR_FRESH_MS, MIRROR_UNTRUSTED_MS, READ_TTL_MS, TerminalUnavailable, boxSteps, boxTerminalScript, createPromptTerminal, type TerminalDeps } from './box-terminal.ts';
import { onBox } from './box-shared.ts';
import { FakeProvider, type ExecResult } from './provider.ts';

/**
 * The prompt terminal (box-terminal.ts) against the real box script, run by bash and node with a stand-in `tmux` and
 * `ps` on PATH, and a fake herdr that records every call. The point of most of these: a cloud Session's prompt is read
 * and answered in its box when its mirror tab is down, and nothing is ever typed into a mirror tab.
 * Never touches the live herdr, 4848 or a box.
 */

const here = path.dirname(fileURLToPath(import.meta.url));
const fixture = (name: string) => fs.readFileSync(path.join(here, '..', 'prompts', 'fixtures', 'screens', name), 'utf8');
const PERMISSION = fixture('claude-permission-bash.txt');
const IDLE = `⏺ done\n\n${'─'.repeat(40)}\n❯ \n${'─'.repeat(40)}\n  ⏵⏵ bypass permissions on\n`;
const ZSH_YN = 'Last login: Mon Dec 14 on ttys003\nme@mac ~ % rm -i notes.txt\nremove notes.txt? (y/n)\n';

const CLAUDE_PS = 'Ss+  bash -c claude --dangerously-skip-permissions; exec bash -l\nSl+  claude --dangerously-skip-permissions\n';
const SHELL_PS = 'Ss+  bash -l\n';

/** tmux as the script uses it: display-message, capture-pane, send-keys. `after` replaces the screen once Enter goes. */
const FAKE_TMUX = `#!/usr/bin/env node
const fs = require('fs'), h = process.env.HOME, a = process.argv.slice(2);
const s = JSON.parse(fs.readFileSync(h + '/state.json', 'utf8'));
fs.appendFileSync(h + '/tmux.log', JSON.stringify(a) + '\\n');
if (a[0] === 'display-message') {
  if (!s.session) process.exit(1);
  console.log(a[a.length - 1].includes('pane_in_mode') ? (s.inMode ? '1' : '0') : '%0 /dev/pts/0');
} else if (a[0] === 'capture-pane') process.stdout.write(s.screen);
else if (a[0] === 'send-keys' && a.includes('Enter') && s.after != null) {
  s.screen = s.after;
  fs.writeFileSync(h + '/state.json', JSON.stringify(s));
}
`;

const dir = fs.realpathSync(fs.mkdtempSync(path.join('/tmp', 'shp-bt-')));
const bin = path.join(dir, 'bin');
const BOX = 'box-1';
const MIRROR = 'p-mirror';
const WORKER = 'p-worker';
const LOCAL = 'p-local';

interface BoxState {
  session?: boolean;
  screen?: string;
  after?: string | null;
  ps?: string;
  inMode?: boolean;
}

const setBox = (s: BoxState) => {
  fs.writeFileSync(path.join(dir, 'state.json'), JSON.stringify({ session: true, screen: IDLE, after: null, inMode: false, ...s }));
  fs.writeFileSync(path.join(dir, 'ps.txt'), s.ps ?? CLAUDE_PS);
  fs.rmSync(path.join(dir, 'tmux.log'), { force: true });
};
const tmuxLog = (): string[][] =>
  fs.existsSync(path.join(dir, 'tmux.log')) ? fs.readFileSync(path.join(dir, 'tmux.log'), 'utf8').trim().split('\n').map((l) => JSON.parse(l) as string[]) : [];
const sent = () => tmuxLog().filter((a) => a[0] === 'send-keys');

const runInBox = (script: string): Promise<ExecResult> =>
  new Promise((resolve) => {
    const c = spawn('bash', ['-s'], { env: { PATH: `${bin}:${process.env.PATH}`, HOME: dir } });
    let stdout = '';
    let stderr = '';
    c.stdout.on('data', (d) => (stdout += d));
    c.stderr.on('data', (d) => (stderr += d));
    c.on('close', (code) => resolve({ code: code ?? 1, stdout, stderr }));
    c.stdin.end(script);
  });

/** A world: one box, a mirror pane and a Worker pane on it, a local pane, and a herdr that records everything. */
function world(opts: { link?: CloudLink | null; attached?: boolean; boxDown?: string | null } = {}) {
  const provider = new FakeProvider();
  provider.boxes.set(BOX, { id: BOX, name: 'b', state: 'running', meta: {} });
  const execs: string[] = [];
  const w = {
    provider,
    execs,
    link: opts.link ?? null,
    attached: opts.attached ?? false,
    /** Answers `mirrorAttached` gives first, one per call (a drop landing mid-read). */
    attachedQueue: [] as boolean[],
    boxDown: opts.boxDown ?? null,
    now: 1_000_000,
    herdr: { reads: [] as string[], keys: [] as string[][], texts: [] as string[], screen: ZSH_YN },
  };
  provider.handlers.push({
    match: 'SHEPHRD_TERM',
    reply: (_id, script) => {
      execs.push(script);
      return w.boxDown ? { code: 255, stdout: '', stderr: w.boxDown } : runInBox(script);
    },
  });
  const deps: Partial<TerminalDeps> = {
    tokens: async (p): Promise<Record<string, string>> => (p === MIRROR || p === WORKER ? { shephrd_runner: 'cloud', shephrd_box: BOX } : {}),
    provider: () => provider,
    link: (p) => (p === MIRROR ? w.link : null),
    mirrorAttached: async () => (w.attachedQueue.length ? w.attachedQueue.shift()! : w.attached),
    herdr: {
      read: async (p) => {
        w.herdr.reads.push(p);
        return w.herdr.screen;
      },
      keys: async (_p, k) => void w.herdr.keys.push(k),
      text: async (_p, t) => void w.herdr.texts.push(t),
    },
    now: () => w.now,
  };
  const terminal = createPromptTerminal(deps);
  const stuck = new StuckPrompts({
    read: (p, o) => terminal.read(p, { lines: 60, maxAgeMs: o?.maxAgeMs, requireBox: o?.requireBox }),
    input: (p, steps, tail) => terminal.input(p, steps, tail),
    keys: () => Promise.reject(new Error('unused')),
    text: () => Promise.reject(new Error('unused')),
    // The confirm loop's clock: each sleep moves past the read cache, so every re-read is a fresh box read.
    now: () => w.now,
    sleep: async (ms) => {
      w.now += Math.max(ms, READ_TTL_MS);
    },
  });
  /** Nothing went to a mirror or local pane through herdr. */
  const noHerdrInput = () => {
    assert.deepEqual(w.herdr.keys, [], 'no herdr send_keys');
    assert.deepEqual(w.herdr.texts, [], 'no herdr send_text');
  };
  return { w, terminal, stuck, noHerdrInput };
}

/** The JSON argument a box script carries. */
const argOf = (script: string) => JSON.parse(Buffer.from(/printf %s '([^']+)'/.exec(script)![1]!, 'base64').toString()) as { mode: string; maxBytes: number };

const DETACHED: CloudLink = { state: 'detached', detail: 'The tab lost its connection to the cloud box.', canReconnect: true, since: 1 };

before(() => {
  fs.mkdirSync(bin);
  fs.writeFileSync(path.join(bin, 'tmux'), FAKE_TMUX, { mode: 0o755 });
  fs.writeFileSync(path.join(bin, 'ps'), '#!/bin/sh\ncat "$HOME/ps.txt"\n', { mode: 0o755 });
});
beforeEach(() => setBox({}));
after(() => fs.rmSync(dir, { recursive: true, force: true }));

describe('prompt terminal: mirror tab down, prompt pending in the box', () => {
  it('detects the prompt from the box and answers it there: Down Enter in one box exec, nothing through herdr', async () => {
    const { w, stuck, noHerdrInput } = world({ link: DETACHED });
    setBox({ screen: PERMISSION, after: IDLE });
    const sp = await stuck.observe(MIRROR, 'Session');
    assert.equal(sp.kind, 'menu');
    assert.equal(sp.options[0]?.label, 'Yes');
    assert.deepEqual(w.herdr.reads, [], 'the mirror tab is never read');
    const out = await stuck.answer(sp.id, { option: 3 });
    assert.equal(out.movedOn, true);
    assert.deepEqual(out.keys, ['down', 'down', 'down', 'enter']);
    assert.deepEqual(sent(), [['send-keys', '-t', '%0', 'Down', 'Down', 'Down', 'Enter']]);
    assert.equal(w.execs.filter((x) => argOf(x).mode === 'input').length, 1, 'the check and the keys are one exec');
    noHerdrInput();
  });

  it('a cloud Worker pane is read and answered in its box too, whatever its Lead link says', async () => {
    const { w, stuck, noHerdrInput } = world({ link: null });
    setBox({ screen: PERMISSION, after: IDLE });
    const sp = await stuck.observe(WORKER, 'Worker');
    await stuck.answer(sp.id, { option: 0 });
    assert.deepEqual(sent(), [['send-keys', '-t', '%0', 'Enter']]);
    assert.deepEqual(w.herdr.reads, []);
    noHerdrInput();
  });

  it('the chat card route: option 0 with the question answers the prompt in the box (no more option 0 = Reconnect)', async () => {
    const { w, terminal, noHerdrInput } = world({ link: DETACHED });
    setBox({ screen: PERMISSION, after: IDLE });
    const parser = new PromptParser(async () => false, terminal);
    const parsed = await parser.prompt(MIRROR);
    assert.equal(parsed.status, 'ready');
    const question = parsed.status === 'ready' ? parsed.prompt!.question! : '';
    const out = await answerPrompt(parser, MIRROR, { optionIndex: 0, expect: question }, terminal);
    assert.deepEqual(out.keys, ['enter']);
    assert.deepEqual(sent(), [['send-keys', '-t', '%0', 'Enter']]);
    assert.deepEqual(w.herdr.reads, []);
    noHerdrInput();
  });

  it('the chat card route refuses an answer without the question on a cloud pane (409), typing nothing', async () => {
    const { terminal, noHerdrInput } = world({ link: DETACHED });
    setBox({ screen: PERMISSION });
    const parser = new PromptParser(async () => false, terminal);
    await assert.rejects(answerPrompt(parser, MIRROR, { optionIndex: 0 }, terminal), (e) => e instanceof PromptChanged && /look again/.test(e.message));
    assert.deepEqual(sent(), []);
    noHerdrInput();
  });

  it('a screen that changes between the check and the keys is refused in the box (409), nothing typed', async () => {
    const { terminal, noHerdrInput } = world({ link: DETACHED });
    setBox({ screen: PERMISSION });
    const read = await terminal.read(MIRROR);
    // The screen the caller checked is not the one in the box by the time the keys would go.
    setBox({ screen: `${PERMISSION}\n(a new line under the menu)` });
    await assert.rejects(terminal.input(MIRROR, [{ keys: ['enter'] }], read.tail), (e) => e instanceof TerminalUnavailable && e.code === 'changed');
    assert.deepEqual(sent(), []);
    noHerdrInput();
  });
});

describe('prompt terminal: box unreachable', () => {
  it('mirror down + box unreachable: no read (never the tab), and the answer is 409 with the link detail', async () => {
    const { w, stuck, noHerdrInput } = world({ link: DETACHED });
    setBox({ screen: PERMISSION });
    const sp = await stuck.observe(MIRROR, 'Session');
    w.boxDown = 'ssh: connect to host box-1 port 22: Connection refused';
    w.now += 60_000;
    await assert.rejects(stuck.answer(sp.id, { option: 0 }), (e) => e instanceof ScreenPromptError && e.status === 409);
    await assert.rejects(stuck.observe(MIRROR, 'Session'), (e) => e instanceof TerminalUnavailable && e.code === 'unreachable');
    assert.deepEqual(w.herdr.reads, [], 'the dropped tab (this Mac’s shell) is never read');
    assert.deepEqual(sent(), []);
    noHerdrInput();
  });

  it('a paused box is not woken by a read: refused from the provider list, no exec', async () => {
    const { w, terminal } = world({ link: DETACHED });
    w.provider.boxes.get(BOX)!.state = 'paused';
    await assert.rejects(terminal.read(MIRROR), (e) => e instanceof TerminalUnavailable && /paused/.test(e.message));
    assert.equal(w.execs.length, 0);
    assert.equal(w.provider.boxes.get(BOX)!.state, 'paused');
  });

  it('stale mirror screen not trusted: link set, tab shows a shell (y/n) → no read of it, no prompt', async () => {
    const { w, terminal } = world({ link: DETACHED, attached: true, boxDown: 'timeout' });
    await assert.rejects(terminal.read(MIRROR), TerminalUnavailable);
    assert.deepEqual(w.herdr.reads, []);
  });

  it('the null-link window (a drop reattach has not seen yet): the tab is read only when its foreground is the ssh', async () => {
    const { w, terminal } = world({ link: null, attached: false, boxDown: 'timeout' });
    await assert.rejects(terminal.read(MIRROR), TerminalUnavailable);
    assert.deepEqual(w.herdr.reads, [], 'a shell in the foreground: not read');
  });

  it('healthy mirror + box exec failing: the read falls back to the tab (source mirror), but an answer is still refused', async () => {
    const { w, terminal, noHerdrInput } = world({ link: null, attached: true, boxDown: 'timeout' });
    w.herdr.screen = PERMISSION;
    const r = await terminal.read(MIRROR);
    assert.equal(r.source, 'mirror');
    assert.deepEqual(w.herdr.reads, [MIRROR]);
    await assert.rejects(terminal.input(MIRROR, [{ keys: ['enter'] }], r.tail), (e) => e instanceof TerminalUnavailable && /Nothing was typed/.test(e.message));
    noHerdrInput();
  });

  it('mirror down + box reachable + no prompt: nothing to answer (409), not the link detail', async () => {
    const { terminal } = world({ link: DETACHED });
    setBox({ screen: IDLE });
    const parser = new PromptParser(async () => false, terminal);
    // An idle composer is not a menu: the parser would ask a model; stub it to "no choice".
    (parser as unknown as { parse: () => Promise<unknown> }).parse = async () => ({ status: 'ready', prompt: null });
    await parser.prompt(MIRROR);
    await assert.rejects(answerPrompt(parser, MIRROR, { optionIndex: 0, expect: 'x' }, terminal), (e) => e instanceof PromptChanged && /not waiting/.test(e.message));
    assert.deepEqual(sent(), []);
  });
});

describe('prompt terminal: never into a shell', () => {
  it('Claude Code exited in the box (its tty is a shell): no read, no keys', async () => {
    const { terminal } = world({ link: DETACHED });
    setBox({ screen: ZSH_YN, ps: SHELL_PS });
    await assert.rejects(terminal.read(MIRROR), (e) => e instanceof TerminalUnavailable && e.code === 'no_agent');
    await assert.rejects(terminal.input(MIRROR, [{ text: 'y' }, { keys: ['enter'] }], 'x'), (e) => e instanceof TerminalUnavailable && e.code === 'no_agent');
    assert.deepEqual(sent(), []);
  });

  it('only named keys from the fixed list; text goes as hex with control bytes stripped', () => {
    assert.throws(() => boxSteps([{ keys: ['ctrl+c'] }]), /no box key/);
    assert.deepEqual(boxSteps([{ keys: ['up', 'shift+tab', 'esc'] }]), [{ keys: ['Up', 'BTab', 'Escape'] }]);
    assert.deepEqual(boxSteps([{ text: 'a\u001b[Ab' }]), [{ hex: ['61', '5b', '41', '62'] }]);
  });

  it('a text answer reaches the box byte-exact as hex, then Enter', async () => {
    const { terminal } = world({ link: DETACHED });
    setBox({ screen: PERMISSION });
    const r = await terminal.read(MIRROR);
    await terminal.input(MIRROR, [{ text: 'ok' }, { keys: ['enter'] }], r.tail);
    assert.deepEqual(sent(), [
      ['send-keys', '-t', '%0', '-H', '6f', '6b'],
      ['send-keys', '-t', '%0', 'Enter'],
    ]);
  });
});

describe('prompt terminal: healthy paths', () => {
  it('a local pane is read and typed through herdr exactly as before', async () => {
    const { w, terminal, stuck } = world();
    w.herdr.screen = PERMISSION;
    const r = await terminal.read(LOCAL);
    assert.equal(r.source, 'pane');
    assert.equal(r.text, PERMISSION, 'not trimmed or redacted: as herdr gave it');
    const sp = await stuck.observe(LOCAL, 'Local');
    const out = await stuck.answer(sp.id, { option: 1 });
    assert.equal(out.movedOn, false, 'the fake herdr screen never changes');
    assert.deepEqual(w.herdr.keys, [['down', 'enter']]);
    assert.equal(w.execs.length, 0);
  });

  it('healthy mirror + box readable: the same prompt as the tab would show, from the box', async () => {
    const { w, stuck } = world({ link: null, attached: true });
    setBox({ screen: PERMISSION });
    w.herdr.screen = PERMISSION;
    const fromBox = await stuck.observe(MIRROR, 'Session');
    const local = world();
    local.w.herdr.screen = PERMISSION;
    const fromTab = await local.stuck.observe(LOCAL, 'Session');
    assert.equal(fromBox.kind, 'menu');
    assert.equal(fromBox.question, fromTab.question);
    assert.deepEqual(fromBox.options, fromTab.options);
    assert.equal(w.execs.length > 0, true, 'the first read of a tab is the box');
  });
});

describe('prompt terminal: mirror first, while it is proven', () => {
  /** A proven mirror: the box read showed the tab's own tail. */
  const proven = async (opts: Parameters<typeof world>[0] = { link: null, attached: true }) => {
    const x = world(opts);
    setBox({ screen: PERMISSION });
    x.w.herdr.screen = PERMISSION;
    const first = await x.terminal.read(MIRROR);
    assert.equal(first.source, 'box', 'the first read is the box, which proves the tab');
    assert.equal(x.w.execs.length, 1);
    x.w.now += READ_TTL_MS + 1;
    return x;
  };

  it('after the box proved the tab, reads come from the tab with no exec and are redacted', async () => {
    const secret = 'ghp_abcdefghijklmnopqrstuvwxyz0123456789ab';
    const shown = `${PERMISSION}\nnote: ${secret}\n`;
    const w = world({ link: null, attached: true });
    setBox({ screen: shown });
    w.w.herdr.screen = shown;
    assert.equal((await w.terminal.read(MIRROR)).source, 'box');
    const execs0 = w.w.execs.length;
    w.w.now += READ_TTL_MS + 1;
    const m = await w.terminal.read(MIRROR);
    assert.equal(m.source, 'mirror');
    assert.ok(!m.text.includes(secret), 'a tab read is redacted like a box read');
    assert.equal(w.w.execs.length, execs0, 'no exec, so nothing against the per-box cap');
  });

  it('the mirror is served without an exec once proven, and every MIRROR_BOX_EVERY-th read goes back to the box', async () => {
    const { w, terminal } = await proven();
    const execs0 = w.execs.length;
    let mirror = 0;
    for (let i = 0; i < MIRROR_BOX_EVERY * 2; i++) {
      w.now += READ_TTL_MS + 1;
      if ((await terminal.read(MIRROR)).source === 'mirror') mirror++;
    }
    assert.ok(mirror >= MIRROR_BOX_EVERY, `served ${mirror} from the tab`);
    assert.ok(w.execs.length - execs0 >= 2 && w.execs.length - execs0 <= 3, 'box reads renew the proof');
  });

  it('only the tab is read: nothing is typed into it, and an answer reads and types in the box', async () => {
    const { w, stuck, noHerdrInput } = await proven();
    const sp = await stuck.observe(MIRROR, 'Session');
    assert.equal(sp.kind, 'menu');
    setBox({ screen: PERMISSION, after: IDLE });
    const execsBefore = w.execs.length;
    const out = await stuck.answer(sp.id, { option: 0 });
    assert.deepEqual(out.keys, ['enter']);
    assert.deepEqual(sent(), [['send-keys', '-t', '%0', 'Enter']]);
    assert.ok(w.execs.length > execsBefore, 'the answer re-read the box, not the tab');
    assert.equal(w.execs.filter((x) => argOf(x).mode === 'input').length, 1);
    noHerdrInput();
  });

  it('requireBox never serves the tab', async () => {
    const { w, terminal } = await proven();
    const execs0 = w.execs.length;
    const r = await terminal.read(MIRROR, { requireBox: true, maxAgeMs: 0 });
    assert.equal(r.source, 'box');
    assert.equal(w.execs.length, execs0 + 1);
  });

  it('not proven yet (no box read of this tab): the box is read', async () => {
    const { w, terminal } = world({ link: null, attached: true });
    setBox({ screen: PERMISSION });
    w.herdr.screen = IDLE; // disagrees with the box: no proof
    assert.equal((await terminal.read(MIRROR)).source, 'box');
    w.now += READ_TTL_MS + 1;
    assert.equal((await terminal.read(MIRROR)).source, 'box', 'a tab that disagreed is distrusted');
    w.herdr.screen = PERMISSION;
    w.now += MIRROR_UNTRUSTED_MS + 1;
    await terminal.read(MIRROR);
    w.now += READ_TTL_MS + 1;
    assert.equal((await terminal.read(MIRROR)).source, 'mirror', 'trusted again once it agreed after the pause');
  });

  it('the proof goes stale after MIRROR_FRESH_MS', async () => {
    const { w, terminal } = await proven();
    w.now += MIRROR_FRESH_MS;
    assert.equal((await terminal.read(MIRROR)).source, 'box');
  });

  for (const [name, change] of [
    ['a link is set', (w: ReturnType<typeof world>['w']) => void (w.link = DETACHED)],
    ['the foreground is not the ssh to this box', (w: ReturnType<typeof world>['w']) => void (w.attached = false)],
  ] as const) {
    it(`falls back to the box when ${name}, and the proof is dropped`, async () => {
      const { w, terminal } = await proven();
      change(w);
      assert.equal((await terminal.read(MIRROR)).source, 'box');
      w.link = null;
      w.attached = true;
      w.now += READ_TTL_MS + 1;
      const execs0 = w.execs.length;
      const back = await terminal.read(MIRROR);
      assert.equal(back.source, 'box', 'it has to be proven again after the drop');
      assert.equal(w.execs.length, execs0 + 1);
    });
  }

  it('the link dropping between the check and the read: the tab text is discarded, the box answers', async () => {
    const { w, terminal } = await proven();
    w.attachedQueue = [true, false]; // before the read: attached; after it: gone
    w.herdr.screen = 'zsh: command not found\nuser@mac ~ %\n\n';
    const r = await terminal.read(MIRROR);
    assert.equal(r.source, 'box');
    assert.ok(!/zsh/.test(r.text), 'the Mac shell never reaches the caller');
  });

  it('an error reading the tab, or an empty tab, falls back to the box', async () => {
    const x = await proven();
    x.w.herdr.screen = '';
    assert.equal((await x.terminal.read(MIRROR)).source, 'box');
    const y = await proven();
    y.w.now += 1;
    (y.w.herdr as { screen: string }).screen = PERMISSION;
    const terminal = createPromptTerminal({
      tokens: async () => ({ shephrd_runner: 'cloud', shephrd_box: BOX }),
      provider: () => y.w.provider,
      link: async () => null,
      mirrorAttached: async () => { throw new Error('process_info failed'); },
      herdr: { read: async () => { throw new Error('boom'); }, keys: async () => {}, text: async () => {} },
      now: () => y.w.now,
    });
    assert.equal((await terminal.read(MIRROR)).source, 'box');
  });

  it('a cut-off or changed prompt on the tab (the box saw a menu) goes back to the box', async () => {
    const { w, terminal } = await proven();
    await terminal.read(MIRROR, { requireBox: true, maxAgeMs: 0 }); // box read: remembers the menu
    w.now += READ_TTL_MS + 1;
    w.herdr.screen = PERMISSION.split('\n').filter((l) => !/^\s*[❯ ]*\s*[23]\./.test(l)).join('\n');
    assert.equal((await terminal.read(MIRROR)).source, 'box');
  });
});

describe('prompt terminal: per-box caps, bounds, redaction', () => {
  it('concurrent reads of one box share one exec, and a read is reused for the TTL', async () => {
    const { w, terminal } = world({ link: DETACHED });
    setBox({ screen: PERMISSION });
    await Promise.all(Array.from({ length: 10 }, () => terminal.read(MIRROR)));
    await terminal.read(WORKER);
    assert.equal(w.execs.length, 1);
  });

  it(`past ${MAX_READS_PER_MIN} reads a minute a box serves its recent read, or refuses; never the tab`, async () => {
    const { w, terminal } = world({ link: DETACHED, attached: true });
    setBox({ screen: PERMISSION });
    for (let i = 0; i < MAX_READS_PER_MIN; i++) {
      await terminal.read(MIRROR, { maxAgeMs: 0 });
      w.now += 1;
    }
    assert.equal(w.execs.length, MAX_READS_PER_MIN);
    w.now += 500;
    const r = await terminal.read(MIRROR);
    assert.equal(r.source, 'box', 'the cached read');
    assert.equal(w.execs.length, MAX_READS_PER_MIN);
    w.now += 15_000;
    await assert.rejects(terminal.read(MIRROR), (e) => e instanceof TerminalUnavailable && e.code === 'rate_limited');
    assert.deepEqual(w.herdr.reads, []);
  });

  it('box reads are bounded and redacted', async () => {
    const { terminal } = world({ link: DETACHED });
    const long = Array.from({ length: 60 }, (_, i) => `${i} ${'x'.repeat(4000)}`).join('\n');
    setBox({ screen: `${long}\nexport GITHUB_TOKEN=ghp_abcdefghijklmnopqrstuvwxyz0123456789AB\n` });
    const r = await terminal.read(MIRROR);
    assert.ok(Buffer.byteLength(r.text) <= 40_000, `${Buffer.byteLength(r.text)} bytes`);
    assert.doesNotMatch(r.text, /ghp_abcdefghij/);
    assert.match(r.text, /ghp_…\[redacted\]/);
    assert.equal(argOf(boxTerminalScript({ mode: 'read', lines: 60 })).maxBytes, BOX_MAX_BYTES);
  });

  it('writes to one box are serialised with Messages (onBox)', async () => {
    const order: string[] = [];
    const slow = onBox('b', async () => {
      await new Promise((r) => setTimeout(r, 30));
      order.push('message');
    });
    const answer = onBox('b', async () => void order.push('answer'));
    await Promise.all([slow, answer]);
    assert.deepEqual(order, ['message', 'answer']);
  });
});
