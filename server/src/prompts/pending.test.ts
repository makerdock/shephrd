import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { readFileSync } from 'node:fs';
import type { AddressInfo } from 'node:net';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import express from 'express';
import type { PendingPrompt } from '@shephrd/shared';
import type { Fleet } from '../fleet.ts';
import { BUTTON_LABEL_MAX, PendingPrompts, PromptError, promptFromHook, promptLayout, resolve, safeSuggestions } from './pending.ts';
import { promptRouter } from './routes.ts';

/**
 * Hook-captured prompts: the two prompt kinds from real hook inputs (fixtures/), how an answer is checked, and the whole
 * answer flow against the plugin's real hook process (plugins/claude-code/hooks/prompt.mjs) standing in for a Claude
 * Code pane: it registers, waits, gets the app's answer and prints the hook output Claude Code reads.
 */

const here = path.dirname(fileURLToPath(import.meta.url));
const fixture = (name: string) => JSON.parse(readFileSync(path.join(here, 'fixtures', name), 'utf8'));
const HOOK = path.resolve(here, '../../../plugins/claude-code/hooks/prompt.mjs');
const ask = fixture('ask-user-question.json');
const bash = fixture('permission-bash.json');
const six = fixture('ask-six-long-options.json');

describe('prompt fixtures', () => {
  it('AskUserQuestion: every question, its header, options with descriptions, multiSelect', () => {
    const p = promptFromHook(ask, 'p1', 1000, 60_000, 'id1')!;
    assert.equal(p.kind, 'question');
    assert.equal(p.title, 'cua install');
    assert.equal(p.body, "cua isn't installed. How should I get it?");
    assert.equal(p.options.length, 4, 'AskUserQuestion takes 2–4 options (Claude Code refuses 5)');
    assert.deepEqual(p.options[0], { n: 1, label: 'Install with the script (Recommended)', description: 'curl -fsSL https://cua.ai/install.sh | sh' });
    assert.equal(p.multiSelect, false);
    assert.equal(p.questions.length, 2);
    assert.equal(p.questions[1]!.multiSelect, true);
    assert.equal(p.questions[1]!.options[2]!.description, null);
    assert.equal(p.freeText, true);
    assert.equal(p.expiresAt, 61_000);
    assert.equal(p.tool, null);
  });

  it('every option of every question, with its description, however many and however long', () => {
    const p = promptFromHook(six, 'p1', 0, 60_000, 'id6')!;
    assert.equal(p.questions.length, 2);
    const [release, channel] = p.questions;
    assert.equal(release!.options.length, 6, 'nothing is dropped past the fourth option');
    assert.deepEqual(release!.options.map((o) => o.n), [1, 2, 3, 4, 5, 6]);
    for (const [i, o] of six.tool_input.questions[0].options.entries()) {
      assert.equal(release!.options[i]!.label, o.label, 'labels are never shortened');
      assert.equal(release!.options[i]!.description, o.description ?? null);
    }
    assert.equal(release!.multiSelect, true);
    assert.equal(release!.layout, 'boxes');
    assert.equal(channel!.layout, 'buttons');
    assert.deepEqual(p.options, release!.options, "the prompt's own options are the first question's, all of them");
  });

  it('layout: buttons only for short, bare, single-pick options; boxes otherwise', () => {
    const o = (label: string, description: string | null = null) => ({ n: 1, label, description });
    assert.equal(promptLayout([o('Yes'), o('No')], false), 'buttons');
    assert.equal(promptLayout([o('Yes'), o('No')], true), 'boxes', 'several picks: checkbox boxes');
    assert.equal(promptLayout([o('Yes', 'go ahead'), o('No')], false), 'boxes', 'a description needs a box');
    assert.equal(promptLayout([o('x'.repeat(BUTTON_LABEL_MAX)), o('No')], false), 'buttons');
    assert.equal(promptLayout([o('x'.repeat(BUTTON_LABEL_MAX + 1)), o('No')], false), 'boxes', 'a long label needs a box');
    const ask1 = promptFromHook(ask, 'p1', 0, 1, 'a')!;
    assert.deepEqual(ask1.questions.map((q) => q.layout), ['boxes', 'boxes']);
    assert.equal(promptFromHook(bash, 'p1', 0, 1, 'b')!.questions[0]!.layout, 'boxes');
  });

  it('a permission request: the exact command, and "don\'t ask again" only with the safe suggestions', () => {
    const p = promptFromHook(bash, 'p1', 0, 60_000, 'id2')!;
    assert.equal(p.kind, 'permission');
    assert.equal(p.tool, 'Bash');
    assert.equal(p.command, 'touch made-by-test.txt');
    assert.equal(p.body, 'Create empty file made-by-test.txt');
    assert.equal(p.alwaysRule, 'Bash(touch *)', 'bypassPermissions and auto mode are never offered');
    assert.deepEqual(p.options.map((o) => [o.n, o.label, o.effect]), [
      [1, 'Yes', 'allow'],
      [2, "Yes, and don't ask again", 'allow-always'],
      [3, 'No', 'deny'],
    ]);
    assert.deepEqual(safeSuggestions(bash.permission_suggestions).map((s) => s.type), ['addRules']);
    // No usable suggestion: no "don't ask again" at all.
    const plain = promptFromHook({ ...bash, permission_suggestions: [{ type: 'setMode', mode: 'bypassPermissions' }] }, 'p1', 0, 1, 'id3')!;
    assert.deepEqual(plain.options.map((o) => o.effect), ['allow', 'deny']);
  });

  it('other tools, AskUserQuestion on PermissionRequest, and bad shapes are not prompts', () => {
    assert.equal(promptFromHook({ ...ask, tool_name: 'Bash' }, 'p', 0, 1), null);
    assert.equal(promptFromHook({ ...bash, tool_name: 'AskUserQuestion' }, 'p', 0, 1), null);
    assert.equal(promptFromHook({ ...ask, tool_input: { questions: [{ question: 'x' }] } }, 'p', 0, 1), null);
    assert.equal(promptFromHook({ hook_event_name: 'Stop' }, 'p', 0, 1), null);
  });

  it('describes other tools by what they touch', () => {
    const edit = promptFromHook({ hook_event_name: 'PermissionRequest', tool_name: 'Edit', tool_input: { file_path: '/r/src/a.ts' } }, 'p', 0, 1)!;
    assert.equal(edit.title, 'Edit a.ts?');
    assert.equal(edit.command, '/r/src/a.ts');
    const mcp = promptFromHook({ hook_event_name: 'PermissionRequest', tool_name: 'mcp__github__create_issue', tool_input: { title: 'x' } }, 'p', 0, 1)!;
    assert.equal(mcp.title, 'Use create_issue (github)?');
    assert.match(mcp.command!, /"title": "x"/);
  });
});

describe('checking an answer', () => {
  const q = promptFromHook(ask, 'p1', 0, 1, 'q')!;
  const perm = promptFromHook(bash, 'p1', 0, 1, 'b')!;

  it('questions: one answer each, option numbers or text, one pick unless multiSelect', () => {
    assert.deepEqual(resolve(q, { answers: [{ choices: [2] }, { choices: [3, 1] }] }), { kind: 'question', picks: [{ options: [1] }, { options: [0, 2] }] });
    assert.deepEqual(resolve(q, { answers: [{ text: ' brew ' }, { choices: [1] }] }), { kind: 'question', picks: [{ text: 'brew' }, { options: [0] }] });
    assert.deepEqual(resolve(q, { cancel: true }), { kind: 'question', dismiss: true });
    const bad = (a: object, re: RegExp) => assert.throws(() => resolve(q, a), (e: Error) => e instanceof PromptError && e.status === 400 && re.test(e.message));
    bad({ answers: [{ choices: [1] }] }, /all 2/);
    bad({ answers: [{ choices: [1, 2] }, { choices: [1] }] }, /one option/);
    bad({ answers: [{ choices: [9] }, { choices: [1] }] }, /no option 9/);
    bad({ answers: [{}, { choices: [1] }] }, /pick an option/);
  });

  it('permissions: allow, allow always, no, no with words, cancel', () => {
    assert.deepEqual(resolve(perm, { answers: [{ choices: [1] }] }), { kind: 'permission', behavior: 'allow', always: false });
    assert.deepEqual(resolve(perm, { answers: [{ choices: [2] }] }), { kind: 'permission', behavior: 'allow', always: true });
    assert.equal((resolve(perm, { answers: [{ choices: [3] }] }) as { behavior: string }).behavior, 'deny');
    assert.deepEqual(resolve(perm, { answers: [{ text: 'use make instead' }] }), { kind: 'permission', behavior: 'deny', message: 'The user said no, and: use make instead', interrupt: false });
    assert.equal((resolve(perm, { cancel: true }) as { interrupt: boolean }).interrupt, true);
    assert.throws(() => resolve(perm, { answers: [{ choices: [4] }] }), PromptError);
  });
});

describe('live prompts', () => {
  it('one per pane; gone when its hook stops polling, when the turn moves on, or when its tool ran', async () => {
    let t = 0;
    const live = new PendingPrompts(() => t);
    const a = live.open(ask, 'p1', 60_000)!;
    const b = live.open(bash, 'p1', 60_000)!;
    assert.equal(live.get(a.id), null, 'a newer prompt on the pane replaces it');
    assert.equal(live.forPanes(['p1'])?.id, b.id);
    t = 31_000;
    assert.equal(live.get(b.id), null, 'no poll for 30 s: its hook is gone');

    const c = live.open(bash, 'p2', 60_000)!;
    live.ranTool('p2', 'Bash', 'ls -la');
    assert.ok(live.get(c.id), 'another command finishing leaves it');
    live.ranTool('p2', 'Bash', 'touch made-by-test.txt');
    assert.equal(live.get(c.id), null, 'its own command ran: answered in the terminal');

    const d = live.open(ask, 'p3', 60_000)!;
    live.clearPane('p3');
    assert.equal(live.get(d.id), null);
  });

  it('an answer nobody collects is a 409, and the prompt goes', async () => {
    const live = new PendingPrompts();
    const p = live.open(bash, 'p1', 60_000)!;
    await assert.rejects(live.answer(p.id, { answers: [{ choices: [1] }] }, 50), (e: Error) => e instanceof PromptError && e.status === 409);
    assert.equal(live.get(p.id), null);
    await assert.rejects(live.answer(p.id, { answers: [{ choices: [1] }] }), (e: Error) => e instanceof PromptError && e.status === 409);
  });
});

/** The prompt routes on a real port, with a stand-in Fleet that knows panes p1 (a Session) and nothing else. */
async function server() {
  const live = new PendingPrompts();
  const fleet = { refreshNow() {}, orchestratorOf: (pane: string) => (pane === 'p1' ? { id: 't1' } : undefined), pendingPrompt: null } as unknown as Fleet;
  const app = express();
  app.use('/api', express.json(), promptRouter(fleet, live));
  const srv = app.listen(0, '127.0.0.1');
  await new Promise((r) => srv.once('listening', r));
  const port = (srv.address() as AddressInfo).port;
  return { live, fleet, port, close: () => new Promise((r) => srv.close(r)) };
}

/** The real hook, as Claude Code runs it: hook input on stdin, decision JSON (or nothing) on stdout. */
function runHook(input: object, env: Record<string, string>) {
  // Not the box's own: in a cloud Session `SHEPHRD_CLOUD=1` sends the hook to the real ~/.shephrd/outbox.jsonl, where the
  // fixture's question reached the live app as a Needs-you card.
  const base = Object.fromEntries(Object.entries(process.env).filter(([k]) => !k.startsWith('SHEPHRD_')));
  const child = spawn(process.execPath, [HOOK], { env: { ...base, ...env }, stdio: ['pipe', 'pipe', 'pipe'] });
  let out = '';
  child.stdout.on('data', (d) => (out += d));
  child.stdin.end(JSON.stringify(input));
  return new Promise<{ code: number | null; out: string }>((done) => child.on('close', (code) => done({ code, out })));
}

async function until<T>(fn: () => T | null | undefined, ms = 5000): Promise<T> {
  const end = Date.now() + ms;
  for (;;) {
    const v = fn();
    if (v) return v;
    if (Date.now() > end) throw new Error('timed out');
    await new Promise((r) => setTimeout(r, 25));
  }
}

const answer = (port: number, id: string, body: object) =>
  fetch(`http://127.0.0.1:${port}/api/prompts/${id}/answer`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) });

describe('answer flow through the real hook', () => {
  it('AskUserQuestion: the picks come back as updatedInput.answers with the original questions', async () => {
    const s = await server();
    try {
      const hook = runHook(ask, { HERDR_PANE_ID: 'p1', SHEPHRD_PORT: String(s.port) });
      const p: PendingPrompt = await until(() => s.live.forPanes(['p1']));
      const res = await answer(s.port, p.id, { answers: [{ choices: [2] }, { choices: [1, 3] }] });
      assert.equal(res.status, 200);
      assert.deepEqual(await res.json(), { ok: true, kind: 'question' });
      const { code, out } = await hook;
      assert.equal(code, 0);
      const h = JSON.parse(out).hookSpecificOutput;
      assert.equal(h.hookEventName, 'PreToolUse');
      assert.equal(h.permissionDecision, 'allow');
      assert.deepEqual(h.updatedInput.questions, ask.tool_input.questions, 'echoed unchanged');
      assert.deepEqual(h.updatedInput.answers, {
        "cua isn't installed. How should I get it?": 'Install with pip',
        'Which checks should run after?': 'Lint, iOS build',
      });
      assert.equal(s.live.get(p.id), null, 'gone once the hook took it');
      assert.equal((await answer(s.port, p.id, { cancel: true })).status, 409, 'a second answer finds nothing waiting');
    } finally {
      await s.close();
    }
  });

  it('multiSelect: every pick comes back, in option order, as the labels joined the way Claude Code joins them', async () => {
    const s = await server();
    try {
      const hook = runHook(six, { HERDR_PANE_ID: 'p1', SHEPHRD_PORT: String(s.port) });
      const p: PendingPrompt = await until(() => s.live.forPanes(['p1']));
      assert.equal(p.questions[0]!.options.length, 6);
      const res = await answer(s.port, p.id, { answers: [{ choices: [6, 1, 4, 5] }, { choices: [2] }] });
      assert.equal(res.status, 200);
      const h = JSON.parse((await hook).out).hookSpecificOutput;
      assert.equal(h.permissionDecision, 'allow');
      const labels = six.tool_input.questions[0].options.map((o: { label: string }) => o.label);
      assert.deepEqual(h.updatedInput.answers, {
        [six.tool_input.questions[0].question]: [labels[0], labels[3], labels[4], labels[5]].join(', '),
        'Which channel?': 'Beta',
      });
    } finally {
      await s.close();
    }
  });

  it('permission: "don\'t ask again" passes only the safe suggestions; No with words denies with them', async () => {
    const s = await server();
    try {
      const env = { HERDR_PANE_ID: 'p1', SHEPHRD_PORT: String(s.port) };
      let hook = runHook(bash, env);
      let p: PendingPrompt = await until(() => s.live.forPanes(['p1']));
      assert.equal((await answer(s.port, p.id, { answers: [{ choices: [2] }] })).status, 200);
      let h = JSON.parse((await hook).out).hookSpecificOutput;
      assert.deepEqual(h, {
        hookEventName: 'PermissionRequest',
        decision: { behavior: 'allow', updatedPermissions: [{ type: 'addRules', rules: [{ toolName: 'Bash', ruleContent: 'touch *' }], behavior: 'allow', destination: 'localSettings' }] },
      });

      hook = runHook(bash, env);
      p = await until(() => s.live.forPanes(['p1']));
      assert.equal((await answer(s.port, p.id, { answers: [{ text: 'run make instead' }] })).status, 200);
      h = JSON.parse((await hook).out).hookSpecificOutput;
      assert.deepEqual(h.decision, { behavior: 'deny', message: 'The user said no, and: run make instead', interrupt: false });
    } finally {
      await s.close();
    }
  });

  it('falls back to the terminal: no answer by the deadline, an unknown pane, or Shephrd down → no output', async () => {
    const s = await server();
    try {
      const started = Date.now();
      const hook = runHook(bash, { HERDR_PANE_ID: 'p1', SHEPHRD_PORT: String(s.port), SHEPHRD_PROMPT_WAIT_S: '5' });
      const p: PendingPrompt = await until(() => s.live.forPanes(['p1']));
      const { code, out } = await hook;
      assert.equal(code, 0);
      assert.equal(out, '');
      assert.ok(Date.now() - started >= 4500);
      assert.equal(s.live.get(p.id), null, 'the hook closed its card on the way out');
      assert.equal((await answer(s.port, p.id, { answers: [{ choices: [1] }] })).status, 409);

      assert.deepEqual(await runHook(bash, { HERDR_PANE_ID: 'other', SHEPHRD_PORT: String(s.port) }), { code: 0, out: '' });
      assert.equal(s.live.all().length, 0);
    } finally {
      await s.close();
    }
    assert.deepEqual(await runHook(bash, { HERDR_PANE_ID: 'p1', SHEPHRD_PORT: '1' }), { code: 0, out: '' });
  });

  it('a bad answer is a 400 and the prompt keeps waiting', async () => {
    const s = await server();
    try {
      const hook = runHook(ask, { HERDR_PANE_ID: 'p1', SHEPHRD_PORT: String(s.port) });
      const p: PendingPrompt = await until(() => s.live.forPanes(['p1']));
      assert.equal((await answer(s.port, p.id, { answers: [{ choices: [1, 2] }, { choices: [1] }] })).status, 400);
      assert.ok(s.live.get(p.id));
      assert.equal((await answer(s.port, p.id, { cancel: true })).status, 200);
      const h = JSON.parse((await hook).out).hookSpecificOutput;
      assert.equal(h.permissionDecision, 'deny');
      assert.match(h.permissionDecisionReason, /dismissed/);
    } finally {
      await s.close();
    }
  });
});
