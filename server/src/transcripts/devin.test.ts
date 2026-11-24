import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { DevinTracker, devinChat, getDevinTracker, locateDevinSession, mainChain, resetDevinDb } from './devin.ts';

// Devin CLI's sessions.db (`~/.local/share/devin/cli`), with the columns the tracker reads, shaped like Devin
// 3000.14's: a forest of message_nodes per session, the main chain ending at sessions.main_chain_id.

const CWD = '/Users/me/repo-worktree';

function devinDb() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'shephrd-devin-'));
  process.env.DEVIN_DATA_DIR = dir;
  resetDevinDb();
  const db = new DatabaseSync(path.join(dir, 'sessions.db'));
  db.exec(`CREATE TABLE sessions (id TEXT PRIMARY KEY, working_directory TEXT NOT NULL, created_at INTEGER NOT NULL,
    last_activity_at INTEGER NOT NULL, main_chain_id INTEGER, hidden INTEGER NOT NULL DEFAULT 0);
    CREATE TABLE message_nodes (row_id INTEGER PRIMARY KEY AUTOINCREMENT, session_id TEXT NOT NULL, node_id INTEGER NOT NULL,
    parent_node_id INTEGER, chat_message TEXT NOT NULL, created_at INTEGER NOT NULL, metadata TEXT, UNIQUE(session_id, node_id));`);
  const node = (session: string, id: number, parent: number | null, msg: Record<string, unknown>, metadata: Record<string, unknown> | null = null) =>
    db.prepare('INSERT INTO message_nodes (session_id, node_id, parent_node_id, chat_message, created_at, metadata) VALUES (?, ?, ?, ?, ?, ?)').run(
      session, id, parent, JSON.stringify(msg), 1795238837 + id, metadata ? JSON.stringify(metadata) : null,
    );
  const session = (id: string, cwd: string, leaf: number, at: number) =>
    db.prepare('INSERT OR REPLACE INTO sessions (id, working_directory, created_at, last_activity_at, main_chain_id) VALUES (?, ?, ?, ?, ?)').run(id, cwd, at, at, leaf);
  return { db, node, session };
}

const user = (id: string, text: string, input = true) => ({ message_id: id, role: 'user', content: text, metadata: { is_user_input: input } });
const asst = (id: string, text: string, calls: { id: string; name: string; arguments: unknown }[] = []) => ({ message_id: id, role: 'assistant', content: text, tool_calls: calls });
const tool = (id: string, callId: string, text: string) => ({ message_id: id, role: 'tool', content: text, tool_call_id: callId });

test('the main chain follows parents, then each compaction back into the chain it summarized', () => {
  const n = (node: number, parent: number | null, summarizedFrom: number | null = null) => [node, { node, parent, summarizedFrom }] as const;
  // Old chain 0→1→2; summarizer branch 3→4 off 2; new chain 5 (summary of 2) → 6 → 7; a subagent chain 8→9.
  const nodes = new Map([n(0, null), n(1, 0), n(2, 1), n(3, 2), n(4, 3), n(5, null, 2), n(6, 5), n(7, 6), n(8, null), n(9, 8)]);
  assert.deepEqual(mainChain(nodes, 7), [0, 1, 2, 5, 6, 7]);
  assert.deepEqual(mainChain(nodes, 2), [0, 1, 2]);
});

test('chat: typed user messages only, assistant text and tools with results, compaction copies shown once', () => {
  const chat = devinChat([
    { node: 0, ts: 1, msg: { message_id: 's', role: 'system', content: 'You are Devin' } },
    { node: 1, ts: 2, msg: user('u1', 'Add mul') },
    { node: 2, ts: 3, msg: asst('a1', 'Reporting first.', [{ id: 'c1', name: 'mcp_call_tool', arguments: { server_name: 'shephrd', tool_name: 'report_to_workspace', arguments: { status: 'started' } } }]) },
    { node: 3, ts: 4, msg: tool('t1', 'c1', '{"ok":true}') },
    { node: 4, ts: 5, msg: asst('a2', '', [{ id: 'c2', name: 'exec', arguments: { command: 'node -e 1' } }, { id: 'c3', name: 'edit', arguments: { file_path: '/r/math.js', old_string: 'a', new_string: 'b' } }]) },
    { node: 5, ts: 6, msg: tool('t2', 'c2', 'boom\n\nExit code: 1') },
    { node: 6, ts: 7, msg: user('r1', '<system-reminder>…</system-reminder>', false) },
    // A compaction copies earlier messages with the same message_id.
    { node: 7, ts: 8, msg: user('u1', 'Add mul') },
    { node: 8, ts: 9, msg: asst('a3', 'Done.') },
  ]);
  assert.deepEqual(chat.map((m) => [m.role, m.text]), [
    ['user', 'Add mul'],
    ['assistant', 'Reporting first.'],
    ['tool', ''],
    ['assistant', 'Done.'],
  ]);
  const report = chat[1]!.tools![0]!;
  assert.deepEqual([report.name, report.state, report.hint, report.detail?.kind], ['mcp__shephrd__report_to_workspace', 'ok', 'shephrd: report_to_workspace', 'mcp']);
  const [exec, edit] = chat[2]!.tools!;
  assert.equal(exec!.state, 'error');
  assert.equal(exec!.detail?.kind === 'shell' && exec!.detail.output, 'boom\n\nExit code: 1');
  assert.equal(edit!.state, 'pending', 'no result yet');
  assert.equal(edit!.detail?.kind, 'edit');
});

test('a session is found by id or by cwd (newest visible), and the tracker reads its main chain as it grows', async () => {
  const { node, session } = devinDb();
  node('bird', 0, null, { message_id: 's', role: 'system', content: 'sys' });
  node('bird', 1, 0, user('u1', 'Add mul'));
  node('bird', 2, 1, asst('a1', 'On it.'));
  // A subagent's branch in the same session.
  node('bird', 3, null, user('sub', 'subagent task'));
  node('bird', 4, 3, asst('sub-a', 'subagent answer'));
  session('bird', CWD, 2, 100);
  session('older', CWD, 0, 50);
  assert.equal(locateDevinSession(null, CWD)?.id, 'bird');
  assert.equal(locateDevinSession('older', '')?.id, 'older');
  assert.equal(locateDevinSession(null, '/elsewhere'), null);

  const t = getDevinTracker('w1:p1', null, CWD)!;
  assert.ok(t instanceof DevinTracker);
  assert.deepEqual((await t.refresh()).map((m) => m.text), ['Add mul', 'On it.']);
  assert.equal((await t.refresh()).length, 0, 'unchanged session: no query beyond the cheap check, nothing sent');

  node('bird', 5, 2, asst('a2', 'Done.'));
  session('bird', CWD, 5, 101);
  assert.deepEqual((await t.refresh()).map((m) => m.text), ['Done.']);
  assert.equal(t.lastAssistantText(), 'Done.');
  assert.equal(getDevinTracker('w1:p1', null, CWD), t, 'same pane, same session: same tracker');
});
