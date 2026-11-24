import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { randomUUID } from 'node:crypto';
import { config } from '../config.ts';
import { getTracker } from './claude.ts';
import { parseReply, QUOTE_MAX, quoteOf, replyText, withReply } from './reply.ts';

test('a reply header round-trips: the quote and id go to replyTo, the text is what you typed', () => {
  const sent = replyText('yes, ship it\nand tag me', { id: '8f2c-uuid', quote: 'Should I merge #41 now?' });
  assert.equal(sent, '[reply to 8f2c-uuid] "Should I merge #41 now?"\nyes, ship it\nand tag me');
  assert.deepEqual(parseReply(sent), { replyTo: { id: '8f2c-uuid', quote: 'Should I merge #41 now?' }, text: 'yes, ship it\nand tag me' });
});

test('a quote is one line and cut to QUOTE_MAX, and may hold quotes of its own', () => {
  const q = quoteOf(`first line\n\nsecond "quoted" ${'x'.repeat(300)}`);
  assert.ok(!q.includes('\n'));
  assert.equal(q.length, QUOTE_MAX);
  assert.ok(q.endsWith('…'));
  const p = parseReply(replyText('ok', { id: 'm1', quote: 'he said "no"' }));
  assert.deepEqual(p?.replyTo, { id: 'm1', quote: 'he said "no"' });
});

test('the Needs-you Re: format reads as a reply to the card, keeping the text after the dash', () => {
  assert.deepEqual(parseReply('Re: Merge the auth PR? (approval ask:req_abc-1) — Merge'), {
    replyTo: { id: 'ask:req_abc-1', quote: 'Merge the auth PR?' },
    text: 'Merge',
  });
  // A title with parentheses of its own.
  assert.deepEqual(parseReply('Re: Fix (iOS) login (answer outcome:req_9) — thanks'), {
    replyTo: { id: 'outcome:req_9', quote: 'Fix (iOS) login' },
    text: 'thanks',
  });
});

test('anything else is not a reply: no header, a header with nothing after it, an agent message', () => {
  assert.equal(parseReply('hello'), null);
  assert.equal(parseReply('[reply to m1] "q"\n   '), null);
  assert.equal(parseReply('Re: lunch?'), null);
  assert.equal(parseReply('see [reply to m1] "q"\nmid-text'), null);
  const agent = { id: 'a', role: 'assistant' as const, text: '[reply to m1] "q"\nhi', ts: 0 };
  assert.equal(withReply(agent), agent);
});

test('a Claude Code transcript shows the reply as replyTo plus your text', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'shephrd-reply-'));
  const prev = config.claudeProjectsDir;
  (config as { claudeProjectsDir: string }).claudeProjectsDir = dir;
  try {
    const cwd = '/Users/me/shephrd';
    const proj = path.join(dir, cwd.replace(/[^a-zA-Z0-9]/g, '-'));
    fs.mkdirSync(proj);
    const sessionId = randomUUID();
    const user = (uuid: string, content: string) =>
      `${JSON.stringify({ type: 'user', uuid, timestamp: new Date().toISOString(), cwd, message: { role: 'user', content } })}\n`;
    fs.writeFileSync(path.join(proj, `${sessionId}.jsonl`), user('u1', 'plain') + user('u2', replyText('go ahead', { id: 'u1', quote: 'plain' })));
    const messages = await getTracker(sessionId, cwd)!.refresh();
    assert.deepEqual(messages.map((m) => [m.text, m.replyTo ?? null]), [['plain', null], ['go ahead', { id: 'u1', quote: 'plain' }]]);
  } finally {
    (config as { claudeProjectsDir: string }).claudeProjectsDir = prev;
  }
});
