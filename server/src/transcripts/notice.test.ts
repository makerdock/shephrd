import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { randomUUID } from 'node:crypto';
import type { ChatMessage } from '@shephrd/shared';
import { config } from '../config.ts';
import { getTracker } from './claude.ts';
import { COMPACTION_PREFIX, noticeOf, relayOf, systemTurn, typedByUser, withNotice } from './notice.ts';
import { isOwnMessage } from './ack.ts';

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

// The user saw Shephrd's own turns as if they had typed them ("the last message was not from me"): the compaction
// summary above all. Every turn Shephrd writes is now tagged where it is sent, and both apps draw it as a chip.

test('systemTurn tags what Shephrd sends, and the parse reads every tag back as a notice', () => {
  assert.equal(noticeOf(systemTurn('report', '"Docs" (w1:t2) reports [done]: merged.'))?.kind, 'report');
  assert.equal(noticeOf(systemTurn('reminder', 'Ping: check the build'))?.kind, 'reminder');
  assert.equal(noticeOf(systemTurn('shephrd', 'Scheduled review: say where it stands.'))?.kind, 'shephrd');
  // A relay stays a bubble (the test above): tagged where it is sent, but not a notice.
  assert.equal(noticeOf(systemTurn('from the Workspace agent', 'Rebase on main.')), undefined);
  assert.deepEqual(noticeOf(systemTurn('from the Supervisor', 'Rebase on main. Then report.\n\n(request sup-1)')), { kind: 'supervisor', summary: 'Rebase on main', body: 'Rebase on main. Then report.\n\n(request sup-1)', title: 'From the Supervisor' });
  // What you type is never one.
  assert.equal(noticeOf('please rebase on main'), undefined);
  assert.equal(noticeOf('I saw [report] in the log'), undefined);
});

test('a compaction summary: by the transcript flag, or by its opening words for history', () => {
  const summary = `${COMPACTION_PREFIX} that ran out of context. The summary below covers the earlier portion of the conversation.\n\nAnalysis: …`;
  assert.deepEqual(noticeOf(summary), { kind: 'compaction', summary: 'Context compacted', body: summary });
  // Flagged explicitly, whatever the words (a future wording change).
  assert.equal(noticeOf('Summary of the earlier conversation: …', true)?.kind, 'compaction');
  assert.equal(withNotice<ChatMessage>({ id: 'c', role: 'user', text: 'Earlier: …', ts: 1 }, true).notice?.kind, 'compaction');
});

test('[shephrd] prompts: the title is the first line up to its colon', () => {
  const run = noticeOf(systemTurn('shephrd', 'Scheduled run “Nightly QA”:\nRun the e2e suite.'));
  assert.equal(run?.title, 'Scheduled run “Nightly QA”');
  assert.equal(run?.body, 'Scheduled run “Nightly QA”:\nRun the e2e suite.');
  const answer = noticeOf(systemTurn('shephrd', 'Answer 2 (alignment a1) to “Which cache?”: Redis'));
  assert.equal(answer?.title, 'Answer 2 (alignment a1) to “Which cache?”');
  assert.equal(answer?.summary, 'Redis');
});

test('Shephrd turns are never your own message (no ack on them)', () => {
  const compacted: ChatMessage = { id: 'c', role: 'user', text: `${COMPACTION_PREFIX} that ran out of context.`, ts: 1 };
  assert.equal(isOwnMessage(compacted), false);
  assert.equal(isOwnMessage({ id: 's', role: 'user', text: systemTurn('shephrd', 'Scheduled review: …'), ts: 1 }), false);
  assert.equal(isOwnMessage({ id: 'u', role: 'user', text: 'ship it', ts: 1 }), true);
});

test('the tracker tags a compaction summary from Claude Code’s isCompactSummary flag', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'shephrd-notice-'));
  const prev = config.claudeProjectsDir;
  (config as { claudeProjectsDir: string }).claudeProjectsDir = dir;
  try {
    const cwd = '/Users/me/compact';
    const proj = path.join(dir, cwd.replace(/[^a-zA-Z0-9]/g, '-'));
    fs.mkdirSync(proj);
    const sessionId = randomUUID();
    const line = (uuid: string, content: string, extra: object = {}) =>
      `${JSON.stringify({ type: 'user', uuid, timestamp: new Date().toISOString(), cwd, ...extra, message: { role: 'user', content } })}\n`;
    fs.writeFileSync(
      path.join(proj, `${sessionId}.jsonl`),
      line('u1', 'hello') + line('u2', 'Earlier we built the chip.', { isCompactSummary: true, isVisibleInTranscriptOnly: true }),
    );
    const messages = await getTracker(sessionId, cwd)!.refresh();
    assert.equal(messages[0]?.notice, undefined);
    assert.deepEqual(messages[1]?.notice, { kind: 'compaction', summary: 'Context compacted', body: 'Earlier we built the chip.' });
  } finally {
    (config as { claudeProjectsDir: string }).claudeProjectsDir = prev;
  }
});

// Agent-to-agent messages: the Workspace agent's relay into a Session, a Project agent's message to its Worker. They
// read as a message block in both apps (`ChatMessage.relay`), not your bubble and not a folded chip. The agent still
// reads the tagged text.

test('a Workspace agent relay is a relay, without its tag, and no notice', () => {
  const m = withNotice<ChatMessage>({ id: 'r', role: 'user', text: systemTurn('from the Workspace agent', 'Rebase on main.\n\nThen rerun the tests.'), ts: 1 });
  assert.deepEqual(m.relay, { from: 'workspace-agent', body: 'Rebase on main.\n\nThen rerun the tests.' });
  assert.equal(m.notice, undefined);
  assert.equal(m.text, '[from the Workspace agent] Rebase on main.\n\nThen rerun the tests.');
});

test('a Project agent message to its Worker is a relay, not a [shephrd] chip', () => {
  const m = withNotice<ChatMessage>({ id: 'w', role: 'user', text: systemTurn('shephrd', 'Message from your Project agent: rebase on main'), ts: 1 });
  assert.deepEqual(m.relay, { from: 'project-agent', body: 'rebase on main' });
  assert.equal(m.notice, undefined);
  // Any other [shephrd] prompt stays a notice.
  assert.equal(withNotice<ChatMessage>({ id: 's', role: 'user', text: '[shephrd] Scheduled run “QA”: go', ts: 1 }).relay, undefined);
});

test('relays: only at the start, only on user turns, and never typed by the user', () => {
  assert.equal(relayOf('please say [from the Workspace agent] hi'), undefined);
  assert.equal(withNotice<ChatMessage>({ id: 'a', role: 'assistant', text: '[from the Workspace agent] x', ts: 1 }).relay, undefined);
  assert.equal(typedByUser('[from the Workspace agent] x'), false);
  assert.equal(typedByUser('[shephrd] Message from your Project agent: x'), false);
  assert.equal(typedByUser('ship it'), true);
  assert.equal(isOwnMessage({ id: 'r', role: 'user', text: '[from the Workspace agent] x', ts: 1 }), false);
});
