import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { EveFold, EveTracker, chatTool, eventTs, userText, type EveEvent } from './eve.ts';

/**
 * The eve chat fold (transcripts/eve.ts): eve's session events in, the same ChatMessages the Claude tracker builds out.
 */

const at = (line: number) => ({ position: { line, index: 0 }, at: new Date(1_700_000_000_000 + line * 1000).toISOString() });
const ev = (line: number, type: string, data: Record<string, unknown>): EveEvent => ({ type, data, meta: at(line) });

describe('eve chat fold', () => {
  it('shows your message without the context block, and a report as a notice', () => {
    const f = new EveFold();
    f.apply(ev(0, 'delivery.consumed', { deliveryId: 'd1', turnId: 't1', parts: [{ kind: 'text', text: '<shephrd-context now="x">\n## Sessions\n</shephrd-context>\n\nship it' }] }));
    assert.equal(f.messages[0]!.role, 'user');
    assert.equal(f.messages[0]!.text, 'ship it');
    assert.equal(f.messages[0]!.id, 'eve:d1');
    f.apply(ev(1, 'delivery.consumed', { deliveryId: 'd2', turnId: 't2', parts: [{ kind: 'text', text: '[report] Session wH:tCP finished: PR opened' }] }));
    assert.equal(f.messages[1]!.notice?.kind, 'report');
  });

  it('streams prose, replaces it with the completed part, and shows reasoning as its own message', () => {
    const f = new EveFold();
    f.apply(ev(0, 'content.delta', { partId: 'r1', kind: 'reasoning', delta: 'thinking…' }));
    f.apply(ev(1, 'content.delta', { partId: 'p1', kind: 'text', delta: 'Hel' }));
    const [partial] = f.apply(ev(2, 'content.delta', { partId: 'p1', delta: 'lo' }));
    assert.equal(partial!.text, 'Hello');
    f.apply(ev(3, 'content.completed', { partId: 'p1', kind: 'text', value: 'Hello there.', phase: 'reply' }));
    f.apply(ev(4, 'content.completed', { partId: 'r1', kind: 'reasoning', value: 'thinking done', phase: 'narration' }));
    assert.deepEqual(f.messages.map((m) => [m.role, m.text, m.reasoning]), [['assistant', '', 'thinking done'], ['assistant', 'Hello there.', undefined]]);
    assert.equal(f.messages[0]!.streaming, undefined, 'a completed reasoning part is no longer arriving');
  });

  it('streams reasoning while it arrives, and drops a blank one', () => {
    const f = new EveFold();
    const [a] = f.apply(ev(0, 'content.delta', { partId: 'r1', kind: 'reasoning', delta: 'Let me ' }));
    assert.deepEqual([a!.reasoning, a!.streaming], ['Let me ', true]);
    assert.equal(f.apply(ev(1, 'content.delta', { partId: 'r1', delta: 'check' }))[0]!.reasoning, 'Let me check');
    f.apply(ev(2, 'content.completed', { partId: 'r2', kind: 'reasoning', value: '  ' }));
    f.apply(ev(3, 'content.delta', { partId: 'r3', kind: 'reasoning', delta: '' }));
    f.apply(ev(4, 'content.completed', { partId: 'r3', kind: 'reasoning', value: '' }));
    assert.deepEqual(f.messages.map((m) => m.id), ['eve:r1']);
  });

  it('shows what eve asked (an approval or question) and a running call\'s own label', () => {
    const f = new EveFold();
    const [q] = f.apply(ev(0, 'interaction.opened', { interactionId: 'i1', subject: { callId: 'c1' }, request: { kind: 'approval', title: 'Delete the file?', prompt: 'rm notes.md', options: [{ id: 'yes', label: 'Approve' }, { id: 'no', label: 'Decline' }] } }));
    assert.match(q!.text, /\*\*Delete the file\?\*\*\n\nrm notes\.md\n\nOptions: Approve · Decline/);
    assert.deepEqual(f.apply(ev(1, 'interaction.opened', { interactionId: 'i2', subject: { turnId: 't' }, request: { kind: 'sign-in', prompt: 'x' } })), []);
    f.apply(ev(2, 'call.requested', { callId: 'c9', owner: { runId: 'r' }, capability: { kind: 'tool', name: 'web_search' }, input: { query: 'x' } }));
    const [step] = f.apply(ev(3, 'call.progress', { callId: 'c9', output: {}, label: 'Searching the web…' }));
    assert.equal(step!.tools!.at(-1)!.hint, 'Searching the web…');
  });

  it('flags a reply as streaming until its part completes or its turn settles', () => {
    const f = new EveFold();
    const [a] = f.apply(ev(0, 'content.delta', { partId: 'p1', kind: 'text', delta: 'Hel' }));
    assert.equal(a!.streaming, true);
    assert.equal(f.apply(ev(1, 'content.delta', { partId: 'p1', delta: 'lo' }))[0]!.streaming, true);
    const [done] = f.apply(ev(2, 'content.completed', { partId: 'p1', kind: 'text', value: 'Hello.' }));
    assert.equal(done!.streaming, undefined);
    // A reply cut off by a failed turn stops streaming too, and the change is sent.
    f.apply(ev(3, 'content.delta', { partId: 'p2', kind: 'text', delta: 'Partial' }));
    const sent = f.apply(ev(4, 'turn.settled', { turnId: 't', outcome: 'failed', error: { message: 'x' } }));
    assert.equal(f.messages.find((m) => m.id === 'eve:p2')!.streaming, undefined);
    assert.ok(sent.some((m) => m.id === 'eve:p2'));
  });

  it('names tools the Claude way, keeps shell output, and records the Session a spawn acted on', () => {
    const f = new EveFold();
    f.apply(ev(0, 'call.requested', { callId: 'c1', owner: { runId: 'r' }, capability: { kind: 'tool', name: 'run_command' }, input: { command: 'git status' } }));
    f.apply(ev(1, 'call.requested', { callId: 'c2', owner: { runId: 'r' }, capability: { kind: 'tool', name: 'spawn_session' }, input: { task: 'fix it' } }));
    f.apply(ev(2, 'call.requested', { callId: 'c3', owner: { runId: 'r' }, capability: { kind: 'control', name: 'wait' } }));
    f.apply(ev(3, 'call.settled', { callId: 'c1', outcome: 'completed', output: 'On branch main' }));
    f.apply(ev(4, 'call.settled', { callId: 'c2', outcome: 'completed', output: '{"orchestratorId":"wH:tCP"}' }));
    assert.equal(f.messages.length, 1, 'consecutive calls share one tool message; control calls are hidden');
    const [shell, spawn] = f.messages[0]!.tools!;
    assert.equal(shell!.name, 'Bash');
    assert.equal(shell!.state, 'ok');
    assert.equal(shell!.detail?.kind === 'shell' ? shell!.detail.output : null, 'On branch main');
    assert.equal(spawn!.name, 'mcp__shephrd__spawn_session');
    assert.equal(f.sessionTargets.get('c2'), 'wH:tCP');
  });

  it('a failed turn is an error line the acks see; a failed call is marked', () => {
    const f = new EveFold();
    f.apply(ev(0, 'call.requested', { callId: 'c1', owner: { runId: 'r' }, capability: { kind: 'tool', name: 'read_file' }, input: { filePath: '/repo/README.md' } }));
    f.apply(ev(1, 'call.settled', { callId: 'c1', outcome: 'failed', error: { code: 'x', message: 'no such file' } }));
    f.apply(ev(2, 'turn.settled', { turnId: 't1', outcome: 'failed', error: { code: 'model_overloaded', message: 'SubQ is overloaded' } }));
    assert.equal(f.messages[0]!.tools![0]!.name, 'Read');
    assert.equal(f.messages[0]!.tools![0]!.state, 'error');
    assert.match(f.messages[1]!.text, /SubQ is overloaded/);
    assert.ok(f.apiErrors.has(f.messages[1]!.id));
  });

  it('pure helpers', () => {
    assert.deepEqual(chatTool('memory__save', { a: 1 }), { name: 'memory__save', input: { a: 1 } });
    assert.equal(chatTool('list_sessions', {}).name, 'mcp__shephrd__list_sessions');
    assert.equal(userText([{ kind: 'file', mediaType: 'image/png' }, { kind: 'text', text: ' hi ' }]), 'hi');
  });

  it('the tracker reads on from its cursor and reports only what changed', async () => {
    const reads: number[] = [];
    const lines: EveEvent[] = [
      ev(0, 'delivery.consumed', { deliveryId: 'd1', parts: [{ kind: 'text', text: 'hi' }] }),
      ev(1, 'content.completed', { partId: 'p1', kind: 'text', value: 'hello', phase: 'reply' }),
    ];
    const t = new EveTracker('s1', 'w1', async function* (_s, _w, start) {
      reads.push(start);
      yield* lines.filter((e) => e.meta!.position!.line >= start);
    });
    assert.equal((await t.refresh()).length, 2);
    lines.push(ev(2, 'content.completed', { partId: 'p2', kind: 'text', value: 'more', phase: 'reply' }));
    const changed = await t.refresh();
    assert.deepEqual(changed.map((m) => m.text), ['more']);
    assert.deepEqual(reads, [0, 2]);
  });
});

describe('eve chat timestamps and usage', () => {
  it('never leaves a message at ts 0: epoch, empty, garbage or missing event times fall back to receipt time', () => {
    const f = new EveFold();
    const before = Date.now();
    const bad = (line: number, type: string, data: Record<string, unknown>, at?: string): EveEvent => ({ type, data, meta: { position: { line, index: 0 }, ...(at === undefined ? {} : { at }) } });
    f.apply(bad(0, 'content.delta', { partId: 'p1', kind: 'text', delta: 'one' }, new Date(0).toISOString()));
    f.apply(bad(1, 'content.completed', { partId: 'p2', kind: 'text', value: 'two' }, ''));
    f.apply(bad(2, 'content.completed', { partId: 'p3', kind: 'text', value: 'three' }, 'not a date'));
    f.apply({ type: 'content.completed', data: { partId: 'p4', kind: 'text', value: 'four' } });
    f.apply(bad(4, 'call.requested', { callId: 'c', capability: { kind: 'tool', name: 'read_file' }, input: {} }, '1970-01-01T00:00:00.000Z'));
    f.apply(bad(5, 'session.ended', {}, new Date(0).toISOString()));
    assert.equal(f.messages.length, 6);
    for (const m of f.messages) assert.ok(m.ts >= before, `${m.id} ts ${m.ts}`);
  });

  it('keeps eve\'s own time when it is a real one', () => {
    assert.equal(eventTs(ev(3, 'x', {})), 1_700_000_003_000);
    const f = new EveFold();
    f.apply(ev(0, 'content.completed', { partId: 'p', kind: 'text', value: 'hi' }));
    assert.equal(f.messages[0]!.ts, 1_700_000_000_000);
  });

  it('sums usage.recorded per turn and reports it once the turn settles', () => {
    const f = new EveFold();
    const seen: Array<[string, number, number]> = [];
    f.onTurnUsage = (id, u) => seen.push([id, u.inputTokens, u.outputTokens]);
    const usage = (line: number, inputTokens: number, outputTokens: number): EveEvent => ({ ...ev(line, 'usage.recorded', { kind: 'model', owner: { runId: 'r' }, usage: { inputTokens, outputTokens, cacheReadTokens: 0, cacheWriteTokens: 0 } }), scope: { turnId: 't1' } });
    f.apply(usage(0, 1000, 20));
    f.apply(usage(1, 1500, 35));
    assert.deepEqual(f.usage.get('t1'), { inputTokens: 2500, outputTokens: 55, cacheReadTokens: 0, cacheWriteTokens: 0, costUsd: 0, calls: 2 });
    f.apply(ev(2, 'turn.settled', { turnId: 't1', outcome: 'completed' }));
    assert.deepEqual(seen, [['t1', 2500, 55]]);
  });
});

describe('eve chat fold: a retried reply', () => {
  const R = '\uE000';
  it('streams the partial live, then the retry replaces it: one clean reply, live and completed', () => {
    const f = new EveFold();
    const [a] = f.apply(ev(0, 'content.delta', { partId: 'r.0', kind: 'text', delta: 'The sky ' }));
    assert.equal(a!.text, 'The sky ', 'the partial is on screen before the failure');
    f.apply(ev(1, 'content.delta', { partId: 'r.0', delta: 'is bl' }));
    assert.equal(f.messages[0]!.text, 'The sky is bl');
    // the model call failed and was retried: the restart marker, then the whole reply again
    const [b] = f.apply(ev(2, 'content.delta', { partId: 'r.0', delta: R }));
    assert.equal(b!.text, '', 'start over');
    f.apply(ev(3, 'content.delta', { partId: 'r.0', delta: 'The sky is blue.' }));
    assert.equal(f.messages[0]!.text, 'The sky is blue.');
    f.apply(ev(4, 'content.completed', { partId: 'r.0', kind: 'text', value: `The sky is bl${R}The sky is blue.`, phase: 'reply' }));
    assert.deepEqual(f.messages.map((m) => [m.role, m.text]), [['assistant', 'The sky is blue.']]);
  });

  it('a retry that says nothing after a partial leaves no empty bubble', () => {
    const f = new EveFold();
    f.apply(ev(0, 'content.delta', { partId: 'r.0', kind: 'text', delta: 'Let me che' }));
    f.apply(ev(1, 'content.completed', { partId: 'r.0', kind: 'text', value: `Let me che${R}` }));
    assert.equal(f.messages.length, 0);
  });

  it('drops opaque (encrypted) reasoning, streamed or completed, and keeps readable reasoning', () => {
    const blob = 'gAAAAABo' + 'Zk3qX9vT1mP0aLw7Yc2R5sNb8UeHj4Dg6FiOtKzVxQ+/'.repeat(8) + '==';
    const f = new EveFold();
    f.apply(ev(0, 'content.completed', { partId: 'r1', kind: 'reasoning', value: blob }));
    f.apply(ev(1, 'content.delta', { partId: 'r2', kind: 'reasoning', delta: blob.slice(0, 20) }));
    const sent = f.apply(ev(2, 'content.delta', { partId: 'r2', delta: blob.slice(20) }));
    assert.deepEqual(sent.map((m) => m.reasoning), [''], 'a streamed fold already sent is emptied so the apps hide it');
    assert.deepEqual(f.apply(ev(3, 'content.completed', { partId: 'r2', kind: 'reasoning', value: blob })), []);
    f.apply(ev(4, 'content.completed', { partId: 'r3', kind: 'reasoning', value: 'Checking the build log for the failing job.' }));
    assert.deepEqual(f.messages.map((m) => [m.id, m.reasoning]), [['eve:r3', 'Checking the build log for the failing job.']]);
  });
});
