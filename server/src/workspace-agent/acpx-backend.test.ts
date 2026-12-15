import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { describe, it } from 'node:test';
import { AcpxBackend, assistantLine, toolResultLine, toolUseLine, userLine } from './acpx-backend.ts';
import { TranscriptTracker } from '../transcripts/claude.ts';

/**
 * The synthesized transcript (acpx-backend.ts) read back by the real transcript tracker: the whole chat pipeline —
 * the poll, acks, decision anchors — consumes Claude-shaped JSONL, so the lines the acpx backend writes must parse
 * into the same chat messages an SDK session's transcript produces. Written to a temp file and ingested by a real
 * `TranscriptTracker`, exactly as the routes' poll does.
 */

describe('the acpx backend’s synthesized transcript', () => {
  it('parses into user, assistant and tool messages through the real tracker', async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'acpx-transcript-'));
    const file = path.join(dir, 's1.jsonl');
    const t0 = Date.now();
    const lines = [
      userLine('what is in flight?', t0),
      toolUseLine({ id: 'tc1', name: 'mcp__shephrd__list_sessions', input: {} }, t0 + 100),
      toolResultLine('tc1', false, t0 + 200),
      toolUseLine({ id: 'tc2', name: 'run_command', input: { command: 'gh pr checks 42' } }, t0 + 300),
      toolResultLine('tc2', true, t0 + 400),
      assistantLine('Two Sessions are in flight.', t0 + 500),
    ];
    fs.writeFileSync(file, `${lines.join('\n')}\n`);

    const tracker = new TranscriptTracker('s1', file);
    await tracker.refresh();
    const roles = tracker.messages.map((m) => m.role);
    assert.deepEqual(roles, ['user', 'tool', 'assistant']);

    const user = tracker.messages[0]!;
    assert.equal(user.text, 'what is in flight?');

    const tools = tracker.messages[1]!;
    assert.equal(tools.tools?.length, 2);
    assert.equal(tools.tools![0]!.name, 'mcp__shephrd__list_sessions');
    assert.equal(tools.tools![0]!.state, 'ok');
    assert.equal(tools.tools![1]!.state, 'error', 'the failed call closes as an error');
    assert.equal(tools.tools![1]!.hint, 'gh pr checks 42', 'the command hint is read from the input');

    const assistant = tracker.messages[2]!;
    assert.equal(assistant.text, 'Two Sessions are in flight.');
    assert.equal(tracker.lastAssistantText(), 'Two Sessions are in flight.');
  });

  it('names every input a prompt held when it ends, and works without ids too (the Supervisor sends none)', async () => {
    const ended: unknown[] = [];
    const b = new AcpxBackend(
      // Fails before acpx would run: the whole batch fails with it.
      { cwd: os.tmpdir(), workspaceId: 'w-acpx-ids', harness: 'codex', env: {}, model: null, systemPromptAppend: '', resume: undefined, contextForTurn: () => { throw new Error('no context'); } },
      { sessionReady: () => {}, turnActivity: () => {}, processEnded: (settling) => ended.push(settling), failed: () => {}, turnEnded: (err, input) => ended.push([err, input]) },
    );
    b.pushSystem('R', 'q2'); // reaches the backend ahead of a message listed before it
    b.pushUser('M', 'q1');
    b.pushUser('no id');
    b.start();
    await new Promise((r) => setTimeout(r, 10));
    b.close();
    assert.deepEqual(ended, [['no context', { id: 'q2' }], ['no context', { id: 'q1' }], ['no context', undefined], []]);
  });

  it('reads incrementally: lines appended later join the same chat', async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'acpx-transcript-'));
    const file = path.join(dir, 's2.jsonl');
    fs.writeFileSync(file, `${userLine('first', Date.now())}\n`);
    const tracker = new TranscriptTracker('s2', file);
    await tracker.refresh();
    assert.equal(tracker.messages.length, 1);
    fs.appendFileSync(file, `${assistantLine('first answer', Date.now())}\n${userLine('second', Date.now())}\n`);
    const changed = await tracker.refresh();
    assert.equal(tracker.messages.length, 3);
    assert.ok(changed.length >= 2, 'the appended lines are the change');
    assert.equal(tracker.lastUserText(), 'second');
  });
});
