import assert from 'node:assert/strict';
import { test } from 'node:test';
import type { PaneProcessInfo } from './client.ts';
import { AGENT_EXITED, ExitedPanes } from './exited.ts';
import { PromptParser } from '../prompts/parse.ts';
import { answerPrompt, PromptChanged } from '../prompts/answer.ts';

const SHELL = 4100;
const shell = (): PaneProcessInfo => ({ pane_id: 'p', shell_pid: SHELL, foreground_process_group_id: SHELL, foreground_processes: [{ pid: SHELL, name: 'zsh', argv0: 'zsh', cmdline: '-zsh' }] });
const claude = (): PaneProcessInfo => ({ pane_id: 'p', shell_pid: SHELL, foreground_process_group_id: 5000, foreground_processes: [{ pid: 5000, name: '2.1.0', argv0: 'claude', cmdline: 'claude --resume' }] });

function setup(info: () => PaneProcessInfo | Error) {
  let now = 0;
  let calls = 0;
  const x = new ExitedPanes({
    processInfo: async () => {
      calls++;
      const r = info();
      if (r instanceof Error) throw r;
      return r;
    },
    now: () => now,
  });
  return { x, calls: () => calls, advance: (ms: number) => (now += ms) };
}

test('an agent pane whose foreground is its shell alone has exited; one cheap check per window', async () => {
  const t = setup(shell);
  assert.equal(await t.x.check('p'), true);
  for (let i = 0; i < 50; i++) assert.equal(await t.x.check('p'), true);
  assert.equal(t.calls(), 1);
});

test('a live agent is not exited, and an agent started again in the pane is seen within a window', async () => {
  let live = false;
  const t = setup(() => (live ? claude() : shell()));
  assert.equal(await t.x.check('p'), true);
  live = true;
  t.advance(11_000);
  assert.equal(await t.x.check('p'), false);
});

test('a failed or empty read never flips a pane to exited, nor an exited one back', async () => {
  let r: PaneProcessInfo | Error = claude();
  const t = setup(() => r);
  assert.equal(await t.x.check('p'), false);
  r = new Error('herdr down');
  t.advance(11_000);
  assert.equal(await t.x.check('p'), false);
  r = shell();
  t.advance(11_000);
  assert.equal(await t.x.check('p'), true);
  r = new Error('herdr down');
  t.advance(11_000);
  assert.equal(await t.x.check('p'), true);
});

test('a cloud mirror pane at its shell is a dropped link, not an exited agent', async () => {
  const t = setup(shell);
  assert.equal(await t.x.check('p', true), false);
  assert.equal(t.calls(), 0);
});

test('the prompt parser says the agent exited instead of reading its shell, and an answer is refused (nothing typed)', async () => {
  const prompts = new PromptParser(async () => true);
  const p = await prompts.prompt('p');
  assert.deepEqual(p, { status: 'failed', error: AGENT_EXITED });
  await assert.rejects(answerPrompt(prompts, 'p', { text: '20M65' }), PromptChanged);
  await assert.rejects(answerPrompt(prompts, 'p', { optionIndex: 0 }), PromptChanged);
});
