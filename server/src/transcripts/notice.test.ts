import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { randomUUID } from 'node:crypto';
import type { ChatMessage } from '@shephrd/shared';
import { config } from '../config.ts';
import { getTracker } from './claude.ts';
import { noticeOf, withNotice } from './notice.ts';

// Regression: the iPhone showed every `[reminder]` turn as a full user bubble (the Session health check runs to a
// dozen lines) and opened a `[report]` to its raw tagged text, while the Mac folded both to one row. The parsing now
// happens once, here, and both apps render `ChatMessage.notice`. The samples are real turns from a live Workspace agent.

test('report_to_workspace: the Session, its tab id, and the status with the summary, without the request id', () => {
  const n = noticeOf(
    '[report] "Scheduled list left padding" (w13P:t1B) reports [started]: Started on the left padding for Scheduled rows (mac/Sources/Shephrd/Views/Workspace/ScheduledList.swift), branch fix/scheduled-list-left-padding-4307. (request req_e12f98b9)',
  );
  assert.deepEqual(n, {
    kind: 'report',
    name: 'Scheduled list left padding',
    tabId: 'w13P:t1B',
    summary: 'started: Started on the left padding for Scheduled rows (mac/Sources/Shephrd/Views/Workspace/ScheduledList.swift), branch fix/scheduled-list-left-padding-4307',
    body: '"Scheduled list left padding" (w13P:t1B) reports [started]: Started on the left padding for Scheduled rows (mac/Sources/Shephrd/Views/Workspace/ScheduledList.swift), branch fix/scheduled-list-left-padding-4307. (request req_e12f98b9)',
  });
});

test('a fleet fact: Session "Name" (branch) [tab]; the summary is its first sentence', () => {
  const n = noticeOf('[report] Session "Fix lag" (fix/lag-a523) [w13P:t19] is blocked, waiting on a decision. Last message: Should I rebase?\nMore.');
  assert.equal(n?.name, 'Fix lag');
  assert.equal(n?.tabId, 'w13P:t19');
  assert.equal(n?.summary, 'is blocked, waiting on a decision');
  assert.ok(n?.body.startsWith('Session "Fix lag"'));
});

test('a new Session and a bracket-only tab id', () => {
  const opened = noticeOf('[report] New Session opened: Session "Scheduled list left padding" (fix/scheduled-list-left-padding-4307) [w13P:t1B], unknown.');
  assert.equal(opened?.name, 'Scheduled list left padding');
  assert.equal(opened?.tabId, 'w13P:t1B');
  assert.equal(opened?.summary, 'unknown');
  const bracket = noticeOf('[report] Session "Scheduled list left padding" [w13P:t1B] ran tests and they fail (2 failed)');
  assert.equal(bracket?.tabId, 'w13P:t1B');
  assert.equal(bracket?.summary, 'ran tests and they fail (2 failed)');
});

test('a batch reads its first fact, after the count', () => {
  const n = noticeOf('[report] 2 updates:\n- "Docs" [w1:t2] was closed automatically: merged.\n- "API" [w1:t3] is blocked.');
  assert.equal(n?.name, 'Docs');
  assert.equal(n?.tabId, 'w1:t2');
  assert.equal(n?.summary, '2 updates · was closed automatically: merged');
});

test('free text keeps its first sentence and finds a tab id anywhere', () => {
  const n = noticeOf('[report] The user approved the plan from "Plan X" [w2:t9] (request req_1). It closes by itself.');
  assert.equal(n?.name, undefined);
  assert.equal(n?.tabId, 'w2:t9');
  assert.equal(n?.summary, 'The user approved the plan from "Plan X" [w2:t9]');
});

test('reminder: title, first line of the task, the Session it is about; body keeps the whole text', () => {
  const text =
    '[reminder] Session health check: 3 changes since the last check (1 moving · 1 stuck). Act on each:\n- "Fix Mac app UI lag" [w13P:t19] is stuck: rebase it.';
  const n = noticeOf(text);
  assert.equal(n?.kind, 'reminder');
  assert.equal(n?.title, 'Session health check');
  assert.equal(n?.summary, '3 changes since the last check (1 moving · 1 stuck). Act on each:');
  assert.equal(n?.body, text.slice('[reminder] '.length));
  const about = noticeOf('[reminder] Coinbase backfill: Ask whether it got an answer (about "Coinbase schema fix" [wA:coinbase])');
  assert.deepEqual(
    { title: about?.title, summary: about?.summary, name: about?.name, tabId: about?.tabId },
    { title: 'Coinbase backfill', summary: 'Ask whether it got an answer', name: 'Coinbase schema fix', tabId: 'wA:coinbase' },
  );
});

test('the user\'s own words, a Reply and a relayed prompt are not notices', () => {
  assert.equal(noticeOf('merge it'), undefined);
  assert.equal(noticeOf('Re: Merge #29? (approval ask:req_7) — Merge #29'), undefined);
  assert.equal(noticeOf('[from the Workspace agent] Build the thing'), undefined);
  // Only a user turn: an agent quoting "[report]" stays its own text.
  assert.equal(withNotice<ChatMessage>({ id: 'a', role: 'assistant', text: '[report] x', ts: 1 }).notice, undefined);
});

test('a transcript read through the tracker carries the notice on the wire', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'shephrd-notice-'));
  const prev = config.claudeProjectsDir;
  (config as { claudeProjectsDir: string }).claudeProjectsDir = dir;
  try {
    const cwd = '/Users/me/notice';
    const proj = path.join(dir, cwd.replace(/[^a-zA-Z0-9]/g, '-'));
    fs.mkdirSync(proj);
    const sessionId = randomUUID();
    const user = (uuid: string, content: string) =>
      `${JSON.stringify({ type: 'user', uuid, timestamp: new Date().toISOString(), cwd, message: { role: 'user', content } })}\n`;
    fs.writeFileSync(path.join(proj, `${sessionId}.jsonl`), user('u1', 'hello') + user('u2', '[reminder] Ping: check the build'));
    const tracker = getTracker(sessionId, cwd)!;
    const messages = await tracker.refresh();
    assert.equal(messages[0]?.notice, undefined);
    assert.deepEqual(messages[1]?.notice, { kind: 'reminder', title: 'Ping', summary: 'check the build', body: 'Ping: check the build' });
  } finally {
    (config as { claudeProjectsDir: string }).claudeProjectsDir = prev;
  }
});
