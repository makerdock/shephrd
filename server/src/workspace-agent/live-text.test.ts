import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { randomUUID } from 'node:crypto';
import { LiveText, type LiveTextUpdate, type StreamEventLike } from './live-text.ts';
import { TranscriptTracker } from '../transcripts/claude.ts';
import { config } from '../config.ts';
import { markStreamed, resetStreamedCache, streamMessageId, streamStart, wasStreamed } from '../transcripts/streamed.ts';

// Regression: the Workspace agent's replies reached the apps (the iPhone app over the LAN listener, and the Mac) only
// once Claude Code had written each finished text block to its JSONL, so a reply showed up all at once. The SDK backend
// now streams the text (`includePartialMessages` → LiveText → `messages` events), and the finished message must replace
// the streamed one in place: same id, same text, also after a server restart.

/** The stream events of one API message whose content blocks are `blocks`, each text block in `chunk`-sized deltas. */
function streamOf(msgId: string, blocks: ({ text: string } | { tool: string })[], chunk = 4): StreamEventLike[] {
  const out: StreamEventLike[] = [{ type: 'message_start', message: { id: msgId } }];
  for (const b of blocks) {
    if ('tool' in b) {
      out.push({ type: 'content_block_start', content_block: { type: 'tool_use' } });
    } else {
      out.push({ type: 'content_block_start', content_block: { type: 'text' } });
      for (let i = 0; i < b.text.length; i += chunk) out.push({ type: 'content_block_delta', delta: { type: 'text_delta', text: b.text.slice(i, i + chunk) } });
    }
    out.push({ type: 'content_block_stop' });
  }
  out.push({ type: 'message_delta' }, { type: 'message_stop' });
  return out;
}

/** What the apps end up holding from the stream: the last text sent per id, and every update in order. */
function play(events: StreamEventLike[]): { byId: Map<string, string>; updates: LiveTextUpdate[] } {
  const live = new LiveText();
  const updates: LiveTextUpdate[] = [];
  for (const ev of events) {
    const u = live.feed(ev);
    if (u) updates.push(u);
  }
  const byId = new Map<string, string>();
  for (const u of updates) byId.set(streamMessageId(u.msgId, u.segment), u.text);
  return { byId, updates };
}

/** The JSONL Claude Code writes for that API message: one `assistant` line per content block, each its own uuid. */
function jsonlOf(msgId: string, blocks: ({ text: string } | { tool: string })[]): string {
  return blocks
    .map((b) =>
      JSON.stringify({
        type: 'assistant',
        uuid: randomUUID(),
        timestamp: new Date().toISOString(),
        message: { id: msgId, role: 'assistant', content: ['tool' in b ? { type: 'tool_use', id: randomUUID(), name: b.tool, input: {} } : { type: 'text', text: b.text }] },
      }),
    )
    .map((l) => `${l}\n`)
    .join('');
}

function transcriptFile(): { sessionId: string; file: string } {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'shephrd-live-text-'));
  const sessionId = randomUUID();
  const file = path.join(dir, `${sessionId}.jsonl`);
  fs.writeFileSync(file, `${JSON.stringify({ type: 'user', uuid: randomUUID(), timestamp: new Date().toISOString(), message: { content: 'tell me about sheep' } })}\n`);
  return { sessionId, file };
}

const assistantText = (t: TranscriptTracker) => new Map(t.messages.filter((m) => m.role === 'assistant').map((m) => [m.id, m.text]));

describe('LiveText', () => {
  it('sends the reply as it grows, many times, under one id', () => {
    const { updates } = play(streamOf('msg_1', [{ text: '1. Sheep were domesticated about 10,000 years ago.' }]));
    assert.ok(updates.length > 5, `expected many updates, got ${updates.length}`);
    assert.deepEqual(new Set(updates.map((u) => u.segment)), new Set([0]));
    for (let i = 1; i < updates.length; i++) assert.ok(updates[i]!.text.startsWith(updates[i - 1]!.text));
    assert.equal(updates.at(-1)!.done, true);
    assert.equal(updates.filter((u) => u.done).length, 1);
  });

  it('joins consecutive text blocks with a blank line and starts a new message after a tool call', () => {
    const { byId } = play(streamOf('msg_2', [{ text: 'Looking.' }, { text: 'Still looking.' }, { tool: 'Read' }, { text: 'Found it.' }]));
    assert.deepEqual([...byId], [
      ['stream:msg_2:0', 'Looking.\n\nStill looking.'],
      ['stream:msg_2:1', 'Found it.'],
    ]);
  });

  it('ignores whitespace-only blocks, thinking and non-text deltas', () => {
    const events: StreamEventLike[] = [
      { type: 'message_start', message: { id: 'msg_3' } },
      { type: 'content_block_start', content_block: { type: 'thinking' } },
      { type: 'content_block_delta', delta: { type: 'thinking_delta', text: 'hmm' } },
      { type: 'content_block_stop' },
      { type: 'content_block_start', content_block: { type: 'text' } },
      { type: 'content_block_delta', delta: { type: 'text_delta', text: '\n\n' } },
      { type: 'content_block_stop' },
      { type: 'content_block_start', content_block: { type: 'text' } },
      { type: 'content_block_delta', delta: { type: 'text_delta', text: 'Hi.' } },
      { type: 'content_block_stop' },
    ];
    assert.deepEqual([...play(events).byId], [['stream:msg_3:0', 'Hi.']]);
  });
});

describe('a streamed reply and its transcript', () => {
  const blocks = [{ text: 'Here is what I found:' }, { text: '1. Ewes.\n2. Rams.' }, { tool: 'mcp__shephrd__list_sessions' }, { text: 'Done, nothing else is running.' }];

  it('the transcript names the finished messages with the streamed ids and the same text', async () => {
    const { sessionId, file } = transcriptFile();
    const msgId = `msg_${randomUUID()}`;
    const { byId } = play(streamOf(msgId, blocks));
    markStreamed(sessionId, msgId);
    fs.appendFileSync(file, jsonlOf(msgId, blocks));
    const tracker = new TranscriptTracker(sessionId, file);
    await tracker.refresh();
    // The apps upsert by id: each streamed message is replaced by its finished copy, nothing is left over or doubled.
    assert.deepEqual(assistantText(tracker), byId);
  });

  it('keeps those ids after a restart (a fresh read of the transcript)', async () => {
    const { sessionId, file } = transcriptFile();
    const msgId = `msg_${randomUUID()}`;
    const { byId } = play(streamOf(msgId, blocks));
    markStreamed(sessionId, msgId);
    fs.appendFileSync(file, jsonlOf(msgId, blocks));
    resetStreamedCache();
    assert.equal(wasStreamed(sessionId, msgId), true);
    const tracker = new TranscriptTracker(sessionId, file);
    await tracker.refresh();
    assert.deepEqual([...assistantText(tracker).keys()], [...byId.keys()]);
  });

  it('a reply that was not streamed keeps its JSONL uuid', async () => {
    const { sessionId, file } = transcriptFile();
    const msgId = `msg_${randomUUID()}`;
    fs.appendFileSync(file, jsonlOf(msgId, [{ text: 'Typed in a terminal.' }]));
    const tracker = new TranscriptTracker(sessionId, file);
    await tracker.refresh();
    const [id] = assistantText(tracker).keys();
    assert.match(id!, /^[0-9a-f-]{36}$/);
  });
});

// Regression: the finished copy of a streamed reply took its JSONL line's timestamp (when the text block ended), not the
// time it started streaming, which both apps had sorted it by. A message you sent while it streamed (a `queued_command`
// attachment, stamped when you sent it) then sat above it once it was finalized: the reply jumped down the chat.
describe('a streamed reply keeps its place in the chat', () => {
  const at = (s: number) => new Date(Date.UTC(2026, 11, 5, 4, 24, s)).toISOString();
  const line = (o: Record<string, unknown>) => `${JSON.stringify({ uuid: randomUUID(), ...o })}\n`;
  // As both apps show a chat: sorted by `ts`. (The file's first prompt, `transcriptFile`, is today's: left out.)
  const order = (t: TranscriptTracker) => [...t.messages].filter((m) => m.text !== 'tell me about sheep').sort((a, b) => a.ts - b.ts).map((m) => m.text);

  function chat(streamedAt: number | null) {
    const { sessionId, file } = transcriptFile();
    const msgId = `msg_${randomUUID()}`;
    if (streamedAt !== null) markStreamed(sessionId, msgId, 0, Date.parse(at(streamedAt)));
    fs.appendFileSync(
      file,
      line({ type: 'user', timestamp: at(28), message: { content: 'I need a settings page on the iPhone' } }) +
        // Sent at :31 while the reply was streaming (from :30); Claude Code logs it after the reply's block ends (:40).
        line({ type: 'attachment', timestamp: at(41), attachment: { type: 'queued_command', prompt: '??', commandMode: 'prompt', timestamp: at(31) } }) +
        line({ type: 'assistant', timestamp: at(40), message: { id: msgId, role: 'assistant', content: [{ type: 'text', text: 'Started a Session for it.' }] } }),
    );
    return { sessionId, file, msgId };
  }

  it('the finished message takes the time it started streaming, not when its block ended', async () => {
    const { sessionId, file, msgId } = chat(30);
    const tracker = new TranscriptTracker(sessionId, file);
    await tracker.refresh();
    const reply = tracker.messages.find((m) => m.role === 'assistant')!;
    assert.equal(reply.id, streamMessageId(msgId, 0));
    assert.equal(reply.ts, Date.parse(at(30)));
    // You, the reply, then your message sent while it streamed.
    assert.deepEqual(order(tracker), ['I need a settings page on the iPhone', 'Started a Session for it.', '??']);
  });

  it('keeps that time after a restart', async () => {
    const { sessionId, file } = chat(30);
    resetStreamedCache();
    const tracker = new TranscriptTracker(sessionId, file);
    await tracker.refresh();
    assert.equal(tracker.messages.find((m) => m.role === 'assistant')!.ts, Date.parse(at(30)));
  });

  it('a reply that was not streamed keeps its line time', async () => {
    const { sessionId, file } = chat(null);
    const tracker = new TranscriptTracker(sessionId, file);
    await tracker.refresh();
    assert.equal(tracker.messages.find((m) => m.role === 'assistant')!.ts, Date.parse(at(40)));
  });

  it('reads the record from before start times (ids only) as streamed, with no start', () => {
    const sessionId = randomUUID();
    fs.writeFileSync(path.join(config.dataDir, 'streamed-messages.json'), JSON.stringify({ [sessionId]: ['msg_old'] }));
    resetStreamedCache();
    assert.equal(wasStreamed(sessionId, 'msg_old'), true);
    assert.equal(streamStart(sessionId, 'msg_old', 0), undefined);
  });
});
