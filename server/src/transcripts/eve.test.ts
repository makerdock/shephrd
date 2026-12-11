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
    assert.deepEqual(f.apply(ev(1, 'content.delta', { partId: 'r2', kind: 'reasoning', delta: blob.slice(0, 20) })), [], 'a part that may be a payload is held back, not sent');
    assert.deepEqual(f.apply(ev(2, 'content.delta', { partId: 'r2', delta: blob.slice(20) })), []);
    assert.deepEqual(f.apply(ev(3, 'content.completed', { partId: 'r2', kind: 'reasoning', value: blob })), []);
    f.apply(ev(4, 'content.completed', { partId: 'r3', kind: 'reasoning', value: 'Checking the build log for the failing job.' }));
    assert.deepEqual(f.messages.map((m) => [m.id, m.reasoning]), [['eve:r3', 'Checking the build log for the failing job.']]);
  });

  it('readable reasoning that starts with one long token is shown, streamed and completed', () => {
    const slug = 'fix_hide_opaque_reasoning_blobs_in_the_workspace_chat';
    const f = new EveFold();
    assert.deepEqual(f.apply(ev(0, 'content.delta', { partId: 'r1', kind: 'reasoning', delta: slug })), [], 'one long token alone cannot be judged yet');
    assert.deepEqual(f.apply(ev(1, 'content.delta', { partId: 'r1', delta: ' is' })), []);
    const [shown] = f.apply(ev(2, 'content.delta', { partId: 'r1', delta: ' the branch' }));
    assert.deepEqual([shown!.reasoning, shown!.streaming], [`${slug} is the branch`, true]);
    const [done] = f.apply(ev(3, 'content.completed', { partId: 'r1', kind: 'reasoning', value: `${slug} is the branch to check.` }));
    assert.deepEqual([done!.reasoning, done!.streaming], [`${slug} is the branch to check.`, undefined]);
    // Held to the end (a single word never leaves the held state), then shown whole.
    f.apply(ev(4, 'content.delta', { partId: 'r2', kind: 'reasoning', delta: 'Thinking' }));
    f.apply(ev(5, 'content.completed', { partId: 'r2', kind: 'reasoning', value: 'Thinking' }));
    // A completed part with no value of its own keeps what was held.
    f.apply(ev(6, 'content.delta', { partId: 'r3', kind: 'reasoning', delta: 'Plan' }));
    f.apply(ev(7, 'content.completed', { partId: 'r3', kind: 'reasoning' }));
    assert.deepEqual(f.messages.map((m) => m.reasoning), [`${slug} is the branch to check.`, 'Thinking', 'Plan']);
  });

  it('a payload completing a part already shown as prose does not replace it', () => {
    const blob = 'Zk3qX9vT1mP0aLw7Yc2R5sNb8UeHj4Dg6FiOtKzVxQ+/'.repeat(4);
    const f = new EveFold();
    f.apply(ev(0, 'content.delta', { partId: 'r1', kind: 'reasoning', delta: 'Let me check ' }));
    const [done] = f.apply(ev(1, 'content.completed', { partId: 'r1', kind: 'reasoning', value: blob }));
    assert.deepEqual([done!.reasoning, done!.streaming], ['Let me check ', undefined]);
    assert.deepEqual(f.messages.map((m) => m.id), ['eve:r1']);
  });

  // The payload that leaked started like this: a dotted version prefix, then one unbroken token.
  const versioned = 'rt1.0.3OQbhmtXDG9UB5GhxWhqymUMTIPGoVxlP5qBDYQDwlK3az726ePHGr4Wp/2Qln3siVNmCef3hRKZhTaJT1OjbyEmQhoNX5ZMpx6Br7+/lc8EJM9d/ul02YHivEYYkkUw3T/';
  const chunks = (s: string, n: number) => s.match(new RegExp(`[\\s\\S]{1,${n}}`, 'g')) ?? [];
  /** One reasoning part through a tracker, one delta per poll: every version the apps were sent, and what is left. */
  const streamPart = async (deltas: string[], value?: string) => {
    const lines: EveEvent[] = [];
    const t = new EveTracker('s-part', 'w1', async function* (_s, _w, start) {
      yield* lines.filter((e) => e.meta!.position!.line >= start);
    });
    const sent: (string | undefined)[] = [];
    const poll = async (e: EveEvent) => {
      lines.push(e);
      for (const m of await t.refresh()) sent.push(m.reasoning);
    };
    for (const [i, delta] of deltas.entries()) await poll(ev(i, 'content.delta', { partId: 'r1', kind: 'reasoning', delta }));
    await poll(ev(deltas.length, 'content.completed', { partId: 'r1', kind: 'reasoning', value }));
    return { sent, left: t.messages.map((m) => [m.reasoning, m.streaming]) };
  };

  it('a versioned-prefix payload makes no message, completed or split across deltas and polls', async () => {
    for (const deltas of [[], [versioned], chunks(versioned, 20), chunks(versioned, 3)]) {
      assert.deepEqual(await streamPart(deltas, versioned), { sent: [], left: [] }, `${deltas.length} deltas`);
    }
    assert.deepEqual(await streamPart(chunks(versioned, 20)), { sent: [], left: [] }, 'completed without a value');
  });

  it('words followed by a payload: the words are shown and stay, the payload never is', async () => {
    const words = 'Let me check the log.\n\n';
    for (const [name, deltas, value] of [
      ['chunks', ['Let me ', 'check the log.\n\n', ...chunks(versioned, 20)], words + versioned],
      ['no completed value', ['Let me ', 'check the log.\n\n', ...chunks(versioned, 20)], undefined],
      ['a completed value that is only the payload', [words, ...chunks(versioned, 20)], versioned],
      ['words and payload in one delta', [words + versioned.slice(0, 40), versioned.slice(40)], words + versioned],
      ['never streamed', [], words + versioned],
    ] as const) {
      const { sent, left } = await streamPart([...deltas], value);
      assert.deepEqual(left, [[words, undefined]], name);
      assert.ok(sent.every((r) => words.startsWith(r!)), `${name}: ${JSON.stringify(sent)}`);
    }
  });

  it('a payload in chunks too short to judge drops out once recognised', async () => {
    const { sent, left } = await streamPart(['Let me check ', ...chunks(versioned, 4)], `Let me check ${versioned}`);
    assert.deepEqual(left, [['Let me check ', undefined]]);
    assert.ok(sent.every((r) => r!.length < 'Let me check '.length + 12), JSON.stringify(sent));
  });

  it('prose on a shown part is never held back: each delta is sent as it comes', async () => {
    const text = 'Reading server/src/transcripts/eve.ts and `isOpaqueReasoning` in docs/overview/STRUCTURE_SERVER.md, then **run** npm test on fix_hide_opaque_reasoning_blobs_in_the_chat.';
    const deltas = ['Reading the ', ...chunks(text, 5)];
    const { sent } = await streamPart(deltas, `Reading the ${text}`);
    assert.deepEqual(sent.slice(0, -1), deltas.map((_, i) => deltas.slice(0, i + 1).join('')));
  });

  it('a short encoded-looking word held at the end of the stream is given back when the part completes', async () => {
    const { sent, left } = await streamPart(['The id is ', 'aB3dE5fG7hJ9']);
    assert.deepEqual([sent, left], [['The id is ', 'The id is aB3dE5fG7hJ9'], [['The id is aB3dE5fG7hJ9', undefined]]]);
  });

  it('an opaque part split across polls never reaches the apps, and leaves nothing streaming', async () => {
    const blob = 'gAAAAABo' + 'Zk3qX9vT1mP0aLw7Yc2R5sNb8UeHj4Dg6FiOtKzVxQ+/'.repeat(8) + '==';
    const lines: EveEvent[] = [];
    const t = new EveTracker('s-opaque', 'w1', async function* (_s, _w, start) {
      yield* lines.filter((e) => e.meta!.position!.line >= start);
    });
    // What the poll in workspace-agent/routes.ts and supervisor/routes.ts sends: the tracker's messages whose id changed.
    const sent: { id: string; reasoning?: string; text: string; streaming?: boolean }[] = [];
    const poll = async () => {
      const changed = new Set((await t.refresh()).map((m) => m.id));
      const out = t.messages.filter((m) => changed.has(m.id)).map((m) => ({ id: m.id, reasoning: m.reasoning, text: m.text, streaming: m.streaming }));
      sent.push(...out);
      return out;
    };
    // The apps' view: the last version of each message sent.
    const shown = () => [...new Map(sent.map((m) => [m.id, m])).values()];

    lines.push(ev(0, 'content.delta', { partId: 'r1', kind: 'reasoning', delta: blob.slice(0, 20) }));
    assert.deepEqual(await poll(), [], 'under 32 chars: not judged opaque yet, and not sent either');
    lines.push(ev(1, 'content.delta', { partId: 'r1', delta: blob.slice(20, 200) }));
    assert.deepEqual(await poll(), []);
    lines.push(ev(2, 'content.delta', { partId: 'r1', delta: blob.slice(200) }), ev(3, 'content.delta', { partId: 'r2', kind: 'reasoning', delta: 'Reading the ' }));
    assert.deepEqual((await poll()).map((m) => [m.id, m.streaming]), [['eve:r2', true]]);
    lines.push(
      ev(4, 'content.completed', { partId: 'r1', kind: 'reasoning', value: blob }),
      ev(5, 'content.completed', { partId: 'r2', kind: 'reasoning', value: 'Reading the build log.' }),
      ev(6, 'content.completed', { partId: 'p1', kind: 'text', value: 'Done.', phase: 'reply' }),
      ev(7, 'turn.settled', { turnId: 't1', outcome: 'completed' }),
    );
    await poll();
    assert.ok(sent.every((m) => !(m.reasoning ?? '').includes(blob.slice(0, 12)) && !m.text.includes(blob.slice(0, 12))), 'no base64 in anything sent');
    assert.deepEqual(shown().map((m) => [m.id, m.reasoning, m.text, m.streaming]), [['eve:r2', 'Reading the build log.', '', undefined], ['eve:p1', undefined, 'Done.', undefined]]);
    assert.deepEqual(t.messages.map((m) => m.id), ['eve:r2', 'eve:p1'], 'what a reload reads is what the poll sent');
  });
});
