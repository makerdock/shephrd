import { after, before, describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { fakeBoxes, newBoxHome } from './fake-box.ts';
import { PROJECT_PANE, PROJECT_TAB, type ParityCore, WS_PANE, startParityCore } from './parity-harness.ts';
import type { ExecResult } from './provider.ts';

/**
 * Messages to a cloud mirror pane, over the real routers (parity harness) and the real box script, run by bash and node
 * with a stand-in `tmux` and `ps` on PATH. The harness's herdr refuses `agent.prompt` on a mirror pane with the error
 * herdr 0.9.5 gives, so every delivery here is one that failed before. Never touches the live herdr, 4848 or a box.
 */

const dir = fs.realpathSync(fs.mkdtempSync(path.join('/tmp', 'shp-')));
const boxes = fakeBoxes();
const bin = path.join(dir, 'bin');

/** What the stand-in tmux does with the Message on Enter, and what `ps` and the screen show. */
interface Box {
  home: string;
  id: string;
  set(s: { takes?: 'turn' | 'queue' | 'nothing' | 'tool-result' | 'screen'; ps?: string; screen?: string; session?: boolean }): void;
  /** Every tmux argv, in order. */
  tmux(): string[][];
  pasted(): string | null;
}

const CLAUDE_PS = 'Ss+  bash -c claude --dangerously-skip-permissions "$(cat brief.md)"; exec bash -l\nSl+  claude --dangerously-skip-permissions Type: bug fix.\n';
const IDLE_SCREEN = `⏺ done\n\n${'─'.repeat(40)}\n❯ \n${'─'.repeat(40)}\n  ⏵⏵ bypass permissions on\n`;

const FAKE_TMUX = `#!/usr/bin/env node
const fs = require('fs'), h = process.env.HOME, a = process.argv.slice(2);
const s = JSON.parse(fs.readFileSync(h + '/state.json', 'utf8'));
fs.appendFileSync(h + '/tmux.log', JSON.stringify(a) + '\\n');
if (a[0] === 'display-message') {
  if (!s.session) process.exit(1);
  console.log(a[a.length - 1].includes('pane_in_mode') ? '0' : '%0 /dev/pts/0');
} else if (a[0] === 'capture-pane') process.stdout.write(s.screen);
else if (a[0] === 'load-buffer') fs.writeFileSync(h + '/buffer', fs.readFileSync(0));
else if (a[0] === 'paste-buffer') fs.copyFileSync(h + '/buffer', h + '/pasted');
else if (a[0] === 'send-keys' && a[a.length - 1] === 'Enter') {
  const text = fs.readFileSync(h + '/pasted', 'utf8');
  const line = { turn: { type: 'user', message: { role: 'user', content: text } }, queue: { type: 'queue-operation', operation: 'enqueue', content: text }, 'tool-result': { type: 'user', message: { role: 'user', content: [{ type: 'tool_result', content: text }] } } }[s.takes];
  if (line) fs.appendFileSync(h + '/.claude/projects/-data-work-x/t.jsonl', JSON.stringify(line) + '\\n');
}
`;

function newBox(name: string): Box {
  const home = newBoxHome(dir, name);
  fs.mkdirSync(path.join(home, '.claude/projects/-data-work-x'), { recursive: true });
  const id = `box-${name}`;
  boxes.homes.set(id, home);
  boxes.provider.boxes.set(id, { id, name, state: 'running', meta: { shephrd: '1' } });
  const b: Box = {
    home,
    id,
    set: (s) => {
      for (const f of ['tmux.log', 'pasted', 'buffer']) fs.rmSync(path.join(home, f), { force: true });
      fs.writeFileSync(path.join(home, 'state.json'), JSON.stringify({ takes: 'turn', screen: IDLE_SCREEN, session: true, ...s }));
      fs.writeFileSync(path.join(home, 'ps.txt'), s.ps ?? CLAUDE_PS);
    },
    tmux: () => (fs.existsSync(path.join(home, 'tmux.log')) ? fs.readFileSync(path.join(home, 'tmux.log'), 'utf8').trim().split('\n').map((l) => JSON.parse(l) as string[]) : []),
    pasted: () => (fs.existsSync(path.join(home, 'pasted')) ? fs.readFileSync(path.join(home, 'pasted'), 'utf8') : null),
  };
  b.set({});
  return b;
}

const runInBox = (home: string, script: string): Promise<ExecResult> =>
  new Promise((resolve) => {
    const c = spawn('bash', ['-s'], { env: { PATH: `${bin}:${process.env.PATH}`, HOME: home } });
    let stdout = '';
    let stderr = '';
    c.stdout.on('data', (d) => (stdout += d));
    c.stderr.on('data', (d) => (stderr += d));
    c.on('close', (code) => resolve({ code: code ?? 1, stdout, stderr }));
    // The wait for the transcript, shortened: the argument is the script's only base64 line.
    c.stdin.end(
      script.replace(/printf %s '([A-Za-z0-9+/=]+)'/, (_, b) => `printf %s '${Buffer.from(JSON.stringify({ ...JSON.parse(Buffer.from(b, 'base64').toString()), confirmMs: 1200 })).toString('base64')}'`),
    );
  });

let core: ParityCore;
let box: Box;
let down: string | null = null;
let mod: typeof import('./prompt.ts');

before(async () => {
  fs.mkdirSync(bin);
  for (const [n, body] of [['tmux', FAKE_TMUX], ['ps', '#!/bin/sh\ncat "$HOME/ps.txt"\n']] as const) {
    fs.writeFileSync(path.join(bin, n), body, { mode: 0o755 });
  }
  box = newBox('p');
  const ws = newBox('w');
  boxes.provider.handlers.unshift({
    match: 'SHEPHRD_PROMPT',
    reply: (id, script) => (down ? { code: 1, stdout: '', stderr: down } : runInBox(boxes.homes.get(id)!, script)),
  });
  core = await startParityCore({ provider: boxes.provider, dir, boxes: { project: box.id, workspace: ws.id } });
  mod = await import('./prompt.ts');
});
after(async () => {
  await core?.close();
  fs.rmSync(dir, { recursive: true, force: true });
  // As in parity.test.ts: the real routers' own timers would keep this process alive after its last test.
  setTimeout(() => process.exit(), 2000);
});

const send = (text: string, pane = PROJECT_PANE) => core.appCall('POST', `/api/agents/${pane}/prompt`, { text });

describe('messages to a cloud mirror pane', () => {
  it('POST /agents/:paneId/prompt reaches the box, and never asks herdr to type into the pane', async () => {
    const at = core.herdrCalls.length;
    const r = await send('Use the blue one.\n\tSecond "line" $HOME `x` \'q\'');
    assert.deepEqual([r.status, r.body], [200, { ok: true, delivery: 'picked_up' }]);
    assert.equal(box.pasted(), 'Use the blue one.\n\tSecond "line" $HOME `x` \'q\'');
    const t = box.tmux();
    assert.ok(t.some((a) => a[0] === 'paste-buffer' && a.includes('-p')), 'bracketed paste: newlines are not Enter');
    assert.equal(t.filter((a) => a[0] === 'send-keys').length, 1);
    const typed = core.herdrCalls.slice(at).filter((m) => ['agent.prompt', 'pane.send_text', 'pane.send_keys', 'pane.send_input'].includes(m));
    assert.deepEqual(typed, []);
  });

  it('mid-turn: the queued Message counts as delivered', async () => {
    box.set({ takes: 'queue' });
    assert.equal((await send('also do this')).status, 200);
  });

  it('send_to_session reaches the box', async () => {
    box.set({});
    const { sendToSession } = await import('../workspace-agent/sessions.ts');
    const o = core.fleet.orchestrators().find((x) => x.id === PROJECT_TAB)!;
    await sendToSession(o, 'please rebase', null);
    assert.match(box.pasted()!, /please rebase/);
  });

  it('not confirmed (the transcript never shows it, or only a tool result does) is an error', async () => {
    for (const takes of ['nothing', 'tool-result'] as const) {
      box.set({ takes });
      const r = await send(`are you there (${takes})`);
      assert.equal(r.status, 500);
      assert.equal(r.body.code, 'box_unconfirmed');
    }
  });

  it('an old transcript line with the same text is not a confirmation', async () => {
    box.set({});
    assert.equal((await send('yes')).status, 200);
    box.set({ takes: 'nothing' });
    assert.equal((await send('yes')).body.code, 'box_unconfirmed');
  });

  it("the box's connection down: a clear error, and nothing goes to the Mac's pane instead", async () => {
    box.set({});
    down = 'instabox: connection refused';
    const at = core.herdrCalls.length;
    const r = await send('hello?');
    down = null;
    assert.equal(r.body.code, 'box_unreachable');
    assert.match(r.body.error, /Couldn't reach this Session's box .*connection refused/);
    assert.ok(!core.herdrCalls.slice(at).some((m) => /prompt|send_/.test(m)));
  });

  it("regression: the CLI's own error (a paused box) is the reason given, as a real box showed", async () => {
    const { execResult } = await import('./instabox.ts');
    const r = execResult({ code: 1, stdout: JSON.stringify({ error: { code: 'cli_error', message: 'sandbox m_1 is paused; run `instabox resume m_1`' } }), stderr: 'instabox: error' });
    assert.deepEqual(r, { code: 1, stdout: '', stderr: 'sandbox m_1 is paused; run `instabox resume m_1`' });
    assert.deepEqual(execResult({ code: 0, stdout: '{"stdout":"a","stderr":"b","exitCode":3}', stderr: '' }), { code: 3, stdout: 'a', stderr: 'b' });
    assert.deepEqual(execResult({ code: 0, stdout: '{"stdout":"a","stderr":"","exitCode":0,"truncated":true}', stderr: '' }), { code: 0, stdout: 'a', stderr: '', truncated: true });
    down = r.stderr;
    const out = await send('hello?');
    down = null;
    assert.match(out.body.error, /m_1 is paused/);
  });

  it('a shell where Claude Code was: nothing is typed', async () => {
    // Only the wrapper's own argv names claude, then only a background claude, then the login shell after it exited.
    for (const ps of ['Ss+  bash -c claude --x; exec bash -l\n', 'Ss+  bash -l\nS    claude --x\n', 'Ss+  -bash\n', 'S+   vim claude\n']) {
      box.set({ ps });
      const r = await send('rm -rf x');
      assert.equal(r.body.code, 'box_no_agent', ps);
      assert.equal(box.pasted(), null);
    }
    box.set({ session: false });
    assert.equal((await send('x')).body.code, 'box_no_agent');
  });

  it('a dialog waiting for a choice: nothing is typed', async () => {
    box.set({ screen: ' ❯ No, exit\n   Yes, I trust this folder\n\n Enter to confirm · Esc to cancel\n\n\n' });
    const r = await send('go on');
    assert.equal(r.body.code, 'agent_blocked');
    assert.equal(box.pasted(), null);
  });

  it('control characters that would end the paste are dropped', () => {
    assert.equal(mod.cleanPrompt('a\u001b[201~\u0003b\r\nc\td'), 'a[201~b\nc\td');
  });

  it('two Messages at once are typed one after the other', async () => {
    box.set({});
    const rs = await Promise.all([send('first one'), send('second one')]);
    assert.deepEqual(rs.map((r) => r.status), [200, 200]);
    const order = box.tmux().map((a) => a[0]).filter((c) => c === 'load-buffer' || c === 'send-keys');
    assert.deepEqual(order, ['load-buffer', 'send-keys', 'load-buffer', 'send-keys']);
  });
});

describe('local panes are unchanged', () => {
  it("goes through herdr's agent.prompt, with its checks, and never to a box", async () => {
    const at = core.herdrCalls.length;
    const execs = boxes.execs.filter((e) => e.script.includes('SHEPHRD_PROMPT')).length;
    assert.equal((await send('hi', WS_PANE)).status, 200);
    assert.ok(core.herdrCalls.slice(at).includes('agent.prompt'));
    assert.equal(boxes.execs.filter((e) => e.script.includes('SHEPHRD_PROMPT')).length, execs);
  });

  it('a pane whose stamps cannot be read is left to herdr to judge', async () => {
    const at = core.herdrCalls.length;
    await mod.promptPane('wP:gone', 'x', { provider: () => assert.fail('no box') });
    assert.deepEqual(core.herdrCalls.slice(at), ['pane.get', 'agent.get', 'agent.prompt']);
  });

  const launching = { code: 'agent_not_ready', message: 'agent wP:p1 is not an active named agent' };

  it('regression: a fresh agent in its first turn (herdr: launch pending) gets the Message once herdr takes it', async () => {
    core.refusePrompt.push({ ...launching }, { ...launching });
    const at = core.herdrCalls.length;
    assert.equal((await send('hi', WS_PANE)).status, 200);
    assert.equal(core.herdrCalls.slice(at).filter((m) => m === 'agent.prompt').length, 3);
  });

  it('still launching when the wait is over: a clear error, and nothing typed around herdr', async () => {
    core.refusePrompt.push(...Array.from({ length: 9 }, () => ({ ...launching })));
    const at = core.herdrCalls.length;
    await assert.rejects(mod.promptPane(WS_PANE, 'hi', { launchWaitMs: 0 }), (e: Error & { code?: string }) => e.code === 'agent_starting' && /not sent/.test(e.message));
    core.refusePrompt.length = 0;
    assert.ok(!core.herdrCalls.slice(at).some((m) => m.startsWith('pane.send')));
  });

  it("herdr's other refusals stand: a blocked agent unretried, a shell in the foreground asked once more and refused", async () => {
    const blocked = { code: 'agent_blocked', message: 'agent wP:p1 is blocked and requires interactive input' };
    core.refusePrompt.push({ ...blocked });
    let at = core.herdrCalls.length;
    assert.equal((await send('hi', WS_PANE)).body.error, blocked.message);
    assert.equal(core.herdrCalls.slice(at).filter((m) => m === 'agent.prompt').length, 1);
    // Same code as a launching agent (`agent_not_ready`): classified by code plus `launchPending`, never by the text.
    // Not launching, so one last try, and herdr's answer stands.
    const shell = { code: 'agent_not_ready', message: 'agent wP:p1 is no longer the pane foreground process', launching: false };
    core.refusePrompt.push({ ...shell }, { ...shell });
    at = core.herdrCalls.length;
    const res = await send('hi', WS_PANE);
    assert.equal(res.body.error, shell.message);
    assert.equal(core.herdrCalls.slice(at).filter((m) => m === 'agent.prompt').length, 2);
  });

  it('a local Message says it was picked up (herdr saw the agent working)', async () => {
    const res = await send('hi', WS_PANE);
    assert.equal(res.status, 200);
    assert.equal(res.body.delivery, 'picked_up');
  });
});
