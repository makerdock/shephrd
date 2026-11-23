import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import type { RichSegment, UiNode } from '@shephrd/shared';
import { PROD_DB_CHANGE_MARKDOWN, PROD_DB_CHANGE_UI } from './fixtures.ts';
import { parseRich } from './parse.ts';

const FENCE = '```';

describe('parseRich', () => {
  it('returns undefined for text with nothing rich', () => {
    assert.equal(parseRich('just **markdown**\n\n```ts\nconst a = 1;\n```'), undefined);
    // Plain markdown with a table is auto-upgraded (upgrade.test.ts); without one it stays undefined.
    assert.notEqual(parseRich(PROD_DB_CHANGE_MARKDOWN), undefined);
    assert.equal(parseRich(''), undefined);
  });

  it('splits markdown and a ui block in order', () => {
    const segs = parseRich(`Intro\n\n${FENCE}ui  \n{"type":"Markdown","props":{"text":"x"}}\n${FENCE}\n\nOutro`);
    assert.deepEqual(segs, [
      { kind: 'markdown', text: 'Intro' },
      { kind: 'ui', nodes: [{ type: 'Markdown', props: { text: 'x' } }], source: 'block' },
      { kind: 'markdown', text: 'Outro' },
    ]);
  });

  it('marks invalid JSON as invalid with the body as text', () => {
    const segs = parseRich(`${FENCE}ui\n{ nope\n${FENCE}`);
    assert.equal(segs?.length, 1);
    const s = segs![0]!;
    assert.ok(s.kind === 'invalid');
    assert.equal(s.text, '{ nope');
    assert.match(s.error, /invalid JSON/);
  });

  it('marks a root that is not a node as invalid', () => {
    const s = parseRich(`${FENCE}ui\n42\n${FENCE}`)![0]!;
    assert.equal(s.kind, 'invalid');
  });

  it('falls back on an unknown root type', () => {
    const s = parseRich(`${FENCE}ui\n{"type":"Hologram","props":{"title":"h"}}\n${FENCE}`)![0]!;
    assert.deepEqual(s, { kind: 'ui', nodes: [{ type: 'Markdown', props: { text: 'h' } }], source: 'block' });
  });

  it('rejects a block over 64 KB', () => {
    const big = JSON.stringify({ type: 'Markdown', props: { text: 'a'.repeat(70 * 1024) } });
    const s = parseRich(`${FENCE}ui\n${big}\n${FENCE}`)![0]!;
    assert.ok(s.kind === 'invalid' && /64 KB/.test(s.error));
  });

  it('treats an unterminated block as pending while streaming, invalid otherwise', () => {
    const text = `Working on it\n${FENCE}ui\n{"type":"Stat",`;
    assert.deepEqual(parseRich(text, { streaming: true }), [
      { kind: 'markdown', text: 'Working on it' },
      { kind: 'pending', text: '{"type":"Stat",' },
    ]);
    const done = parseRich(text)!;
    assert.equal(done[1]!.kind, 'invalid');
  });

  it('only accepts the info string `ui`', () => {
    assert.equal(parseRich(`${FENCE}uix\n{}\n${FENCE}`), undefined);
    assert.equal(parseRich(`${FENCE}json-ui\n{}\n${FENCE}`), undefined);
  });

  it('ignores a ui fence inside another code block', () => {
    const text = `${FENCE}${FENCE}markdown\n${FENCE}ui\n{"type":"Markdown","props":{"text":"x"}}\n${FENCE}\n${FENCE}${FENCE}`;
    assert.equal(parseRich(text), undefined);
  });

  it('handles CRLF and several blocks', () => {
    const md = (t: string) => `${FENCE}ui\r\n{"type":"Markdown","props":{"text":"${t}"}}\r\n${FENCE}`;
    const segs = parseRich(`${md('a')}\r\nmid\r\n${md('b')}`)!;
    assert.deepEqual(segs.map((s) => s.kind), ['ui', 'markdown', 'ui']);
  });
});

describe('parseRich: the prod DB change message, end to end', () => {
  const segs = parseRich(PROD_DB_CHANGE_UI)!;

  it('has markdown, one ui block, markdown', () => {
    assert.deepEqual(segs.map((s) => s.kind), ['markdown', 'ui', 'markdown']);
    assert.match((segs[0] as { text: string }).text, /^Done\./);
    assert.match((segs[2] as { text: string }).text, /next monitor pass\?$/);
  });

  const ui = segs[1] as Extract<RichSegment, { kind: 'ui' }>;

  it('renders a BeforeAfter, a Row of one Stat and a StatusList', () => {
    assert.equal(ui.source, 'block');
    assert.deepEqual(ui.nodes.map((n) => n.type), ['BeforeAfter', 'Row', 'StatusList']);
  });

  it('marks the after rows: CoinDesk changed, Bloomberg and U.Today added, nothing removed', () => {
    const ba = ui.nodes[0] as Extract<UiNode, { type: 'BeforeAfter' }>;
    const before = ba.props.before.table!;
    assert.deepEqual(before.rows[0]!.cells, {
      id: 'fd5409e8-3c1b-4f7a-9d2e-0b6c8a51e9a1',
      label: 'CoinDesk Test',
      enabled: false,
      tags: [],
      pack: 'Crypto',
    });
    assert.equal(ba.props.before.note, 'No Bloomberg Markets or U.Today rows.');
    const rows = ba.props.after.table!.rows;
    assert.deepEqual(
      rows.map((r) => [r.cells.label, r.mark, r.changed]),
      [
        ['CoinDesk', 'changed', ['label', 'enabled', 'tags']],
        ['Bloomberg Markets', 'added', undefined],
        ['U.Today', 'added', undefined],
      ],
    );
    // bool and tags cells were coerced from postgres text.
    assert.deepEqual(rows.map((r) => [r.cells.enabled, r.cells.tags]), [
      [true, ['picks_only']],
      [true, ['picks_only']],
      [true, ['picks_only']],
    ]);
    assert.equal(rows[1]!.cells.pack, 'Markets & Macro');
  });

  it('keeps the stat and the status items', () => {
    const row = ui.nodes[1] as Extract<UiNode, { type: 'Row' }>;
    assert.deepEqual(row.children, [
      { type: 'Stat', props: { label: 'RSS feeds in prod', value: 12, detail: 'all enabled', tone: 'success' } },
    ]);
    const list = ui.nodes[2] as Extract<UiNode, { type: 'StatusList' }>;
    assert.deepEqual(list.props.items.map((i) => i.status), ['unconfirmed', 'warning']);
    assert.match(list.props.items[0]!.text, /15-minute pass/);
    assert.match(list.props.items[1]!.text, /rss2json/);
  });
});
