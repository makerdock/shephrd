import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { CodexTracker, commandLine, isInteractiveRollout, locateCodexRollout, readCodexMeta } from './codex.ts';

// Codex rollouts (`~/.codex/sessions/YYYY/MM/DD/rollout-<ts>-<id>.jsonl`), shaped like Codex 0.160's: a session_meta
// line, then `event_msg` `item_completed` items next to the `response_item`s for the same turn.

const CWD = '/Users/me/repo-worktree';

const meta = (id: string, cwd: string, originator = 'codex_cli_rs', source: unknown = 'cli') =>
  JSON.stringify({ timestamp: '2026-11-23T21:14:17.782Z', type: 'session_meta', payload: { id, cwd, originator, source, base_instructions: { text: 'x'.repeat(200_000) } } });
const item = (ts: string, it: Record<string, unknown>) => JSON.stringify({ timestamp: ts, type: 'event_msg', payload: { type: 'item_completed', item: it } });
const responseItem = (ts: string, p: Record<string, unknown>) => JSON.stringify({ timestamp: ts, type: 'response_item', payload: p });

function sessions(): { root: string; day: string } {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'shephrd-codex-'));
  const day = path.join(root, '2026', '11', '23');
  fs.mkdirSync(day, { recursive: true });
  return { root, day };
}

const ID = '01a20a42-74e2-7f03-89df-3d842fa41bfd';

function itemsRollout(day: string, id = ID, cwd = CWD, originator?: string) {
  const file = path.join(day, `rollout-2026-11-23T16-14-17-${id}.jsonl`);
  fs.writeFileSync(
    file,
    [
      meta(id, cwd, originator),
      responseItem('2026-11-23T21:14:19.000Z', { type: 'message', role: 'user', content: [{ type: 'input_text', text: '<environment_context>…</environment_context>' }] }),
      item('2026-11-23T21:14:19.908Z', { type: 'UserMessage', id: 'u1', content: [{ type: 'text', text: 'Add sub to math.js' }] }),
      item('2026-11-23T21:14:23.146Z', { type: 'AgentMessage', id: 'a1', content: [{ type: 'Text', text: 'Adding it now.' }], phase: 'commentary' }),
      responseItem('2026-11-23T21:14:24.000Z', { type: 'custom_tool_call', call_id: 'c1', name: 'exec', input: 'tools.exec_command(…)' }),
      item('2026-11-23T21:14:25.000Z', { type: 'Reasoning', id: 'r1', summary_text: ['thinking'] }),
      item('2026-11-23T21:14:25.100Z', { type: 'CommandExecution', id: 'e1', command: ['/bin/zsh', '-lc', 'cat math.js'], status: 'completed', aggregated_output: 'export const add = 1;\n' }),
      item('2026-11-23T21:14:26.000Z', { type: 'CommandExecution', id: 'e2', command: ['/bin/zsh', '-lc', 'false'], status: 'failed', aggregated_output: '' }),
      item('2026-11-23T21:14:27.000Z', {
        type: 'McpToolCall', id: 'm1', server: 'shephrd', tool: 'report_to_workspace', arguments: { status: 'started' }, status: 'completed', result: { content: [], isError: false },
      }),
      item('2026-11-23T21:14:28.000Z', { type: 'FileChange', id: 'f1', changes: { '/r/math.js': { type: 'update', unified_diff: '@@ -1,1 +1,2 @@\n export const add = 1;\n+export const sub = 2;\n', move_path: null } } }),
      item('2026-11-23T21:14:29.000Z', { type: 'AgentMessage', id: 'a2', content: [{ type: 'Text', text: 'Done: https://github.com/o/r/pull/7' }], phase: 'final_answer' }),
      '',
    ].join('\n'),
  );
  return file;
}

test('a rollout is found by session id, else by cwd, and a headless (acpx) rollout in the same cwd is never bound', () => {
  const { root, day } = sessions();
  const file = itemsRollout(day);
  const acpxId = '01a20a42-0000-7000-8000-000000000001';
  const acpx = itemsRollout(day, acpxId, CWD, 'acpx');
  // The headless one is newer.
  fs.utimesSync(acpx, new Date(), new Date(Date.now() + 10_000));
  assert.equal(locateCodexRollout(ID, '', root), file);
  assert.equal(locateCodexRollout(acpxId, '', root), acpx, 'by id, a headless rollout is still found (closed Sessions)');
  assert.equal(locateCodexRollout(null, CWD, root), file);
  assert.equal(locateCodexRollout(null, '/elsewhere', root), null);
  assert.equal(readCodexMeta(file)?.cwd, CWD, 'a 200 KB session_meta line is read whole');
  assert.equal(isInteractiveRollout({ id: 'x', cwd: CWD, originator: 'codex_cli_rs', source: { subagent: { other: 'guardian' } } }), false);
});

test('items become the chat: user and agent text, consecutive tools under one message, response_items ignored', async () => {
  const { day } = sessions();
  const t = new CodexTracker(itemsRollout(day));
  const changed = await t.refresh();
  assert.equal(t.sessionId, ID);
  assert.deepEqual(
    t.messages.map((m) => [m.role, m.text]),
    [
      ['user', 'Add sub to math.js'],
      ['assistant', 'Adding it now.'],
      ['tool', ''],
      ['assistant', 'Done: https://github.com/o/r/pull/7'],
    ],
  );
  assert.equal(changed.length, 4);
  const tools = t.messages[2]!.tools!;
  assert.deepEqual(tools.map((x) => [x.name, x.state, x.detail?.kind]), [
    ['exec_command', 'ok', 'shell'],
    ['exec_command', 'error', 'shell'],
    ['mcp__shephrd__report_to_workspace', 'ok', 'mcp'],
    ['apply_patch', 'ok', 'edit'],
  ]);
  assert.equal(tools[0]!.hint, 'cat math.js');
  assert.deepEqual(tools[3]!.detail, { kind: 'edit', file: '/r/math.js', before: '', after: 'export const sub = 2;' });
  assert.equal(t.messages[3]!.prUrl, 'https://github.com/o/r/pull/7');
  assert.equal((await t.refresh()).length, 0, 'nothing new, nothing sent');
});

test('appended lines arrive incrementally, including a line split across two writes', async () => {
  const { day } = sessions();
  const file = itemsRollout(day);
  const t = new CodexTracker(file);
  await t.refresh();
  const next = item('2026-11-23T21:15:00.000Z', { type: 'UserMessage', id: 'u2', content: [{ type: 'text', text: 'Also add mul' }] });
  fs.appendFileSync(file, next.slice(0, 40));
  assert.equal((await t.refresh()).length, 0);
  fs.appendFileSync(file, `${next.slice(40)}\n`);
  const changed = await t.refresh();
  assert.deepEqual(changed.map((m) => m.text), ['Also add mul']);
  assert.equal(t.lastUserText(), 'Also add mul');
});

test('a legacy rollout (no items) reads user/agent messages and function calls with their outputs', async () => {
  const { day } = sessions();
  const file = path.join(day, 'rollout-2026-09-01T10-00-00-legacy.jsonl');
  fs.writeFileSync(
    file,
    [
      meta('legacy', CWD),
      JSON.stringify({ timestamp: '2026-09-01T10:00:01Z', type: 'event_msg', payload: { type: 'user_message', message: 'run the tests' } }),
      responseItem('2026-09-01T10:00:02Z', { type: 'function_call', name: 'shell', call_id: 'k1', arguments: JSON.stringify({ command: ['bash', '-lc', 'npm test'] }) }),
      responseItem('2026-09-01T10:00:03Z', { type: 'function_call_output', call_id: 'k1', output: JSON.stringify({ output: 'ok 1\n', metadata: { exit_code: 0 } }) }),
      JSON.stringify({ timestamp: '2026-09-01T10:00:04Z', type: 'event_msg', payload: { type: 'agent_message', message: 'All green.' } }),
      '',
    ].join('\n'),
  );
  const t = new CodexTracker(file);
  await t.refresh();
  assert.deepEqual(t.messages.map((m) => m.role), ['user', 'tool', 'assistant']);
  const call = t.messages[1]!.tools![0]!;
  assert.equal(call.state, 'ok');
  assert.deepEqual(call.detail, { kind: 'shell', command: 'npm test', description: null, output: 'ok 1\n' });
});

test('commandLine takes the script out of a login-shell argv', () => {
  assert.equal(commandLine(['/bin/zsh', '-lc', 'git status']), 'git status');
  assert.equal(commandLine(['ls', '-la']), 'ls -la');
  assert.equal(commandLine('echo hi'), 'echo hi');
});
