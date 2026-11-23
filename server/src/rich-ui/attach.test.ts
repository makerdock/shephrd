import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { describe, it } from 'node:test';
import type { ChatMessage } from '@shephrd/shared';
import { TranscriptTracker } from '../transcripts/claude.ts';
import { mightBeRich, withRich } from './attach.ts';
import { PROD_DB_CHANGE_MARKDOWN, PROD_DB_CHANGE_UI } from './fixtures.ts';

const FENCE = '```';

describe('withRich', () => {
  it('sets rich on assistant text with a ui block or a table, and nothing else', () => {
    const ui: ChatMessage = withRich({ id: '1', role: 'assistant', text: PROD_DB_CHANGE_UI, ts: 0 });
    assert.deepEqual(
      ui.rich?.map((s) => s.kind),
      ['markdown', 'ui', 'markdown'],
    );
    const md = withRich({ id: '2', role: 'assistant', text: PROD_DB_CHANGE_MARKDOWN, ts: 0 });
    assert.ok(md.rich?.some((s) => s.kind === 'ui' && s.source === 'auto'));
    assert.equal(withRich({ id: '3', role: 'assistant', text: 'plain **prose**', ts: 0 }).rich, undefined);
    for (const role of ['user', 'system', 'tool'] as const) {
      assert.equal(withRich({ id: '4', role, text: PROD_DB_CHANGE_UI, ts: 0 }).rich, undefined, role);
    }
  });

  it('clears rich when the text stops being rich, and is deterministic', () => {
    const msg = withRich({ id: '1', role: 'assistant', text: PROD_DB_CHANGE_UI, ts: 0 });
    assert.deepEqual(msg.rich, withRich({ ...msg, rich: undefined }).rich);
    msg.text = 'nothing';
    assert.equal('rich' in withRich(msg), false);
  });

  it('gives a pending segment for an unterminated block only while streaming', () => {
    const text = `Checking.\n\n${FENCE}ui\n{"type":"Stat","props":`;
    const live = withRich({ id: '1', role: 'assistant', text, ts: 0 }, { streaming: true });
    assert.deepEqual(live.rich, [
      { kind: 'markdown', text: 'Checking.' },
      { kind: 'pending', text: '{"type":"Stat","props":' },
    ]);
    const done = withRich({ id: '1', role: 'assistant', text, ts: 0 });
    assert.equal(done.rich?.[1]?.kind, 'invalid');
  });

  it('pre-checks cheaply', () => {
    assert.equal(mightBeRich('a | b without a delimiter row'), false);
    assert.equal(mightBeRich('| a | b |\n|---|---|'), true);
    assert.equal(mightBeRich(`${FENCE}ui\n{}`), true);
  });
});

describe('Claude transcript → rich', () => {
  it('attaches rich to assistant text from a JSONL line, not to user text', async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'rich-ui-'));
    const file = path.join(dir, 's.jsonl');
    const lines = [
      { type: 'user', uuid: 'u1', timestamp: '2026-01-01T00:00:00Z', message: { content: PROD_DB_CHANGE_UI } },
      {
        type: 'assistant',
        uuid: 'a1',
        timestamp: '2026-01-01T00:00:01Z',
        message: { id: 'm1', content: [{ type: 'text', text: 'Intro.' }] },
      },
    ];
    fs.writeFileSync(file, lines.map((l) => JSON.stringify(l)).join('\n') + '\n');
    try {
      const t = new TranscriptTracker('s', file);
      const first = await t.refresh();
      assert.equal(first.find((m) => m.role === 'user')?.rich, undefined);
      assert.equal(first.find((m) => m.role === 'assistant')?.rich, undefined);

      // A second text block of the same message is appended to it: rich is recomputed on the joined text.
      const more = {
        type: 'assistant',
        uuid: 'a2',
        timestamp: '2026-01-01T00:00:02Z',
        message: { id: 'm1', content: [{ type: 'text', text: PROD_DB_CHANGE_UI }] },
      };
      fs.appendFileSync(file, JSON.stringify(more) + '\n');
      const second = await t.refresh();
      const a = second.find((m) => m.role === 'assistant')!;
      assert.match(a.text, /^Intro\.\n\nDone\./);
      assert.deepEqual(
        a.rich?.map((s) => (s.kind === 'ui' ? `ui:${s.source}` : s.kind)),
        ['markdown', 'ui:block', 'markdown'],
      );
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });
});
