import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import type { ChatMessage } from '@shephrd/shared';
import { TranscriptTracker, sessionTargetOf } from './claude.ts';
import { type AckSources, deriveAcks, isOwnMessage, withAcks } from './ack.ts';

// The bug: a message you sent while the Workspace agent was mid-turn was absorbed into that turn. Claude Code logs it
// only as a `queued_command` attachment, so the chat never showed it, and the agent's tools-only handling of it
// (`send_to_session`, no text) left nothing on screen. These lines mirror that transcript (2026-11-23, Lumen).

const line = (o: object) => JSON.stringify(o);
const at = (s: number) => new Date(Date.UTC(2026, 10, 23, 21, 52, s)).toISOString();

function fixture(lines: object[]): TranscriptTracker {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ack-'));
  const file = path.join(dir, 's.jsonl');
  fs.writeFileSync(file, `${lines.map(line).join('\n')}\n`);
  return new TranscriptTracker('s', file);
}

const spawnTurn = [
  { type: 'user', uuid: 'u1', timestamp: at(0), message: { content: 'add a feedback tool that posts to slack' } },
  {
    type: 'assistant',
    uuid: 'a1',
    timestamp: at(26),
    message: { id: 'm1', content: [{ type: 'tool_use', id: 'toolu_spawn', name: 'mcp__shephrd__spawn_session', input: { title: 'Feedback tool', kind: 'feature', prompt: 'p', request: 'r' } }] },
  },
  // Sent while the spawn was running: absorbed mid-turn.
  {
    type: 'attachment',
    uuid: 'q1',
    timestamp: at(31),
    attachment: { type: 'queued_command', prompt: 'we dont need a full server, a function call would work', commandMode: 'prompt', timestamp: at(31) },
  },
  { type: 'queue-operation', operation: 'remove', timestamp: at(38), content: 'we dont need a full server, a function call would work', reason: 'absorbed_mid_turn' },
  {
    type: 'user',
    uuid: 'r1',
    timestamp: at(38),
    message: { content: [{ type: 'tool_result', tool_use_id: 'toolu_spawn', content: [{ type: 'text', text: '{"orchestratorId":"wH:tCP","branch":"feat/x"}' }] }] },
  },
  {
    type: 'assistant',
    uuid: 'a2',
    timestamp: at(44),
    message: { id: 'm2', content: [{ type: 'tool_use', id: 'toolu_send', name: 'mcp__shephrd__send_to_session', input: { session: 'wH:tCP', prompt: 'Scope change: a plain function call.' } }] },
  },
  {
    type: 'user',
    uuid: 'r2',
    timestamp: at(45),
    message: { content: [{ type: 'tool_result', tool_use_id: 'toolu_send', content: [{ type: 'text', text: '{"sent":"wH:tCP","requestId":"req_1"}' }] }] },
  },
];

const report = { type: 'user', uuid: 'rep', timestamp: at(50), message: { content: '[report] "Feedback tool" (wH:tCP) reports [started]: …' } };

const sources = (tracker: TranscriptTracker, live: AckSources['live'] = { status: 'idle', error: null }): AckSources => ({
  live,
  sessionTargets: tracker.sessionTargets,
  apiErrors: tracker.apiErrors,
  label: (ref) => (ref === 'wH:tCP' ? 'Feedback tool' : null),
});

test('a message absorbed mid-turn shows in the chat, in order, with its own text', async () => {
  const t = fixture(spawnTurn);
  await t.refresh();
  const users = t.messages.filter((m) => m.role === 'user');
  assert.deepEqual(users.map((m) => m.text), ['add a feedback tool that posts to slack', 'we dont need a full server, a function call would work']);
  const i = t.messages.findIndex((m) => m.id === 'q1');
  // After the spawn it interrupted, before the send that handled it.
  assert.ok(t.messages.slice(0, i).some((m) => m.tools?.some((c) => c.name.endsWith('spawn_session'))));
  assert.ok(t.messages.slice(i).some((m) => m.tools?.some((c) => c.name.endsWith('send_to_session'))));
  // Results still reach the call they answer across the inserted message.
  assert.equal(t.messages.flatMap((m) => m.tools ?? []).find((c) => c.id === 'toolu_spawn')?.state, 'ok');
});

test('tools-only turn: 👍 "Sent to" the Session, with its name', async () => {
  const t = fixture([...spawnTurn, report]);
  await t.refresh();
  const acks = deriveAcks(t.messages, sources(t));
  assert.deepEqual(acks.get('q1'), { state: 'done', kind: 'sent', targets: [{ ref: 'wH:tCP', label: 'Feedback tool' }] });
  assert.deepEqual(acks.get('u1'), { state: 'done', kind: 'started', targets: [{ ref: 'wH:tCP', label: 'Feedback tool' }] });
  // Shephrd's own turns get no ack.
  assert.equal(acks.has('rep'), false);
});

test('text reply: 👍 only, no extra line', async () => {
  const t = fixture([
    ...spawnTurn,
    { type: 'assistant', uuid: 'a3', timestamp: at(48), message: { id: 'm3', content: [{ type: 'text', text: 'Got it. I changed the feedback session to a plain function call.' }] } },
    report,
  ]);
  await t.refresh();
  assert.deepEqual(deriveAcks(t.messages, sources(t)).get('q1'), { state: 'done', kind: 'replied', targets: [] });
});

test('in progress: the newest message is "working" while the agent runs, done once it stops', async () => {
  const t = fixture([{ type: 'user', uuid: 'u9', timestamp: at(0), message: { content: 'what is the cheapest model for ingestion?' } }]);
  await t.refresh();
  assert.deepEqual(deriveAcks(t.messages, sources(t, { status: 'working', error: null })).get('u9'), { state: 'working', kind: null, targets: [] });
  assert.equal(deriveAcks(t.messages, sources(t, { status: 'waiting', error: null })).get('u9')?.state, 'working');
  // Idle with nothing written: still acknowledged.
  assert.deepEqual(deriveAcks(t.messages, sources(t, { status: 'idle', error: null })).get('u9'), { state: 'done', kind: 'noted', targets: [] });
});

test('in progress with a tool already called: "working", kind already known', async () => {
  const t = fixture(spawnTurn);
  await t.refresh();
  const ack = deriveAcks(t.messages, sources(t, { status: 'working', error: null })).get('q1');
  assert.equal(ack?.state, 'working');
  assert.equal(ack?.kind, 'sent');
  // The earlier message's window closed when the next one arrived: it is done even though the turn goes on.
  assert.equal(deriveAcks(t.messages, sources(t, { status: 'working', error: null })).get('u1')?.state, 'done');
});

test('error: an API error in the turn, or the agent failing on the newest message', async () => {
  const t = fixture([
    { type: 'user', uuid: 'u1', timestamp: at(0), message: { content: 'hello' } },
    { type: 'assistant', uuid: 'e1', timestamp: at(2), isApiErrorMessage: true, message: { id: 'me', content: [{ type: 'text', text: 'API Error: 529 Overloaded' }] } },
    { type: 'user', uuid: 'u2', timestamp: at(9), message: { content: 'try again' } },
  ]);
  await t.refresh();
  const acks = deriveAcks(t.messages, sources(t, { status: 'error', error: 'Claude Code process exited with code 1' }));
  assert.deepEqual(acks.get('u1'), { state: 'error', kind: 'noted', targets: [], error: 'API Error: 529 Overloaded' });
  assert.deepEqual(acks.get('u2'), { state: 'error', kind: 'noted', targets: [], error: 'Claude Code process exited with code 1' });
  // A turn that ended badly (max turns) leaves the agent idle with an error.
  assert.equal(deriveAcks(t.messages, sources(t, { status: 'idle', error: 'Turn ended: error_max_turns' })).get('u2')?.state, 'error');
});

test('a send that failed ("No Session …") names no target; the input\'s session is the fallback ref', async () => {
  const t = fixture([
    { type: 'user', uuid: 'u1', timestamp: at(0), message: { content: 'tell the other one' } },
    { type: 'assistant', uuid: 'a1', timestamp: at(1), message: { id: 'm1', content: [{ type: 'tool_use', id: 'k1', name: 'mcp__shephrd__send_to_session', input: { session: 'wH:tZZ', prompt: 'x' } }] } },
    { type: 'user', uuid: 'r1', timestamp: at(2), message: { content: [{ type: 'tool_result', tool_use_id: 'k1', content: [{ type: 'text', text: 'No Session "wH:tZZ". Call list_sessions.' }] }] } },
  ]);
  await t.refresh();
  assert.equal(t.sessionTargets.size, 0);
  // The chat row shows what the tool said.
  assert.equal(t.messages.flatMap((m) => m.tools ?? [])[0]?.result, 'No Session "wH:tZZ". Call list_sessions.');
  assert.deepEqual(deriveAcks(t.messages, sources(t)).get('u1'), { state: 'done', kind: 'sent', targets: [{ ref: 'wH:tZZ', label: 'wH:tZZ' }] });
  assert.equal(sessionTargetOf('No Session'), null);
  assert.equal(sessionTargetOf('{"sent":"wH:t1"}'), 'wH:t1');
});

test('withAcks copies: the tracker\'s messages are never changed', async () => {
  const t = fixture([...spawnTurn, report]);
  await t.refresh();
  const out = withAcks(t.messages, sources(t));
  assert.ok(out.find((m) => m.id === 'q1')?.ack);
  assert.equal(t.messages.find((m) => m.id === 'q1')?.ack, undefined);
  assert.equal(isOwnMessage({ id: 'x', role: 'user', text: '[reminder] check', ts: 0 } as ChatMessage), false);
});
