import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { EveFold, EveTracker, chatTool, userText, type EveEvent } from './eve.ts';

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

  it('streams prose, replaces it with the completed part, and never shows reasoning', () => {
    const f = new EveFold();
    f.apply(ev(0, 'content.delta', { partId: 'r1', kind: 'reasoning', delta: 'thinking…' }));
    f.apply(ev(1, 'content.delta', { partId: 'p1', kind: 'text', delta: 'Hel' }));
    const [partial] = f.apply(ev(2, 'content.delta', { partId: 'p1', delta: 'lo' }));
    assert.equal(partial!.text, 'Hello');
    f.apply(ev(3, 'content.completed', { partId: 'p1', kind: 'text', value: 'Hello there.', phase: 'reply' }));
    f.apply(ev(4, 'content.completed', { partId: 'r1', kind: 'reasoning', value: 'thinking done', phase: 'narration' }));
    assert.deepEqual(f.messages.map((m) => [m.role, m.text]), [['assistant', 'Hello there.']]);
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
