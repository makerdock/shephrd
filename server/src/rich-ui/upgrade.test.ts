import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import type { BeforeAfterProps, RichSegment, TableProps, UiNode } from '@shephrd/shared';
import { PROD_DB_CHANGE_MARKDOWN } from './fixtures.ts';
import { parseRich } from './parse.ts';
import { upgradeText } from './upgrade.ts';

const FENCE = '```';

function onlyNode(segs: RichSegment[] | undefined, i = 0): UiNode {
  const s = segs?.[i];
  assert.ok(s && s.kind === 'ui', `segment ${i} is ui`);
  assert.equal(s.source, 'auto');
  assert.equal(s.nodes.length, 1);
  return s.nodes[0]!;
}

function table(node: UiNode): TableProps {
  assert.equal(node.type, 'Table');
  return node.props as TableProps;
}

describe('upgradeText: GFM tables', () => {
  it('upgrades a table, inferring column kinds', () => {
    const md = [
      'Rows:',
      '',
      '| id | short | enabled | tags | count | name |',
      '|---|---|---|---|---|---|',
      '| fd5409e8-3c1b-4f7a-9d2e-0b6c8a51e9a1 | 0b6c8a51e9 | t | {a,b} | 3 | x |',
      '| 2b7e0c44-91d3-4a5f-8e6b-7f1a2c3d4e5f | fd5409e8-… | ✗ | {} | 12.5 | y |',
      '',
      'Done.',
    ].join('\n');
    const segs = upgradeText(md);
    assert.equal(segs.length, 3);
    assert.deepEqual(segs[0], { kind: 'markdown', text: 'Rows:' });
    assert.deepEqual(segs[2], { kind: 'markdown', text: 'Done.' });
    const t = table(onlyNode(segs, 1));
    assert.deepEqual(
      t.columns.map((c) => [c.key, c.kind, c.align]),
      [
        ['id', 'id', undefined],
        ['short', 'id', undefined],
        ['enabled', 'bool', undefined],
        ['tags', 'tags', undefined],
        ['count', 'number', 'trailing'],
        ['name', undefined, undefined],
      ],
    );
    assert.deepEqual(t.rows[0]!.cells, {
      id: 'fd5409e8-3c1b-4f7a-9d2e-0b6c8a51e9a1',
      short: '0b6c8a51e9',
      enabled: true,
      tags: ['a', 'b'],
      count: 3,
      name: 'x',
    });
    assert.equal(t.rows[1]!.cells.enabled, false);
    assert.deepEqual(t.rows[1]!.cells.tags, []);
    assert.equal(t.rows[1]!.cells.count, 12.5);
  });

  it('respects alignment colons and strips inline markdown from headers and cells', () => {
    const md = [
      '| **Name** | `path` | Size |',
      '|:---|:---:|---:|',
      '| **server** | `src/a.ts` | big |',
      '| ~~old~~ | b\\|c | small |',
    ].join('\n');
    const t = table(onlyNode(upgradeText(md)));
    assert.deepEqual(
      t.columns.map((c) => [c.key, c.align]),
      [
        ['Name', 'leading'],
        ['path', undefined],
        ['Size', 'trailing'],
      ],
    );
    assert.deepEqual(t.rows[0]!.cells, { Name: 'server', path: 'src/a.ts', Size: 'big' });
    assert.deepEqual(t.rows[1]!.cells, { Name: 'old', path: 'b|c', Size: 'small' });
  });

  it('pads short rows, drops extra cells and dedupes header keys', () => {
    const t = table(onlyNode(upgradeText('| a | a | |\n--|--|--\n1 | 2 | 3 | 4\n5')));
    // "5" has no pipe, so it ends the table and stays markdown.
    assert.deepEqual(
      t.columns.map((c) => c.key),
      ['a', 'a_2', 'col3'],
    );
    assert.deepEqual(t.rows[0]!.cells, { a: 1, a_2: 2, col3: 3 });
  });

  it('does not upgrade a table inside a code fence', () => {
    const md = `See:\n\n${FENCE}\n| a | b |\n|---|---|\n| 1 | 2 |\n${FENCE}\n\n~~~md\n| a | b |\n|---|---|\n| 1 | 2 |\n~~~`;
    assert.deepEqual(upgradeText(md), [{ kind: 'markdown', text: md }]);
    assert.equal(parseRich(md), undefined);
  });

  it('leaves malformed tables as markdown', () => {
    const cases = [
      '| a | b |\n| 1 | 2 |', // no delimiter row
      '| a | b |\n|---|\n| 1 | 2 |', // delimiter cell count differs from the header
      '| a | b |\n|---|---|', // no body rows
      '| a | b |\n|--x|---|\n| 1 | 2 |', // not a delimiter
      '> | a | b |\n> |---|---|\n> | 1 | 2 |', // blockquote
      '    | a | b |\n    |---|---|\n    | 1 | 2 |', // indented code
      'just a | pipe\nand --- | dashes', // prose
    ];
    for (const md of cases) assert.deepEqual(upgradeText(md), [{ kind: 'markdown', text: md }], md);
  });

  it('keeps adjacent tables in one ui segment and text around them', () => {
    const segs = upgradeText('| a |\n|---|\n| 1 |\n\n| b |\n|---|\n| 2 |\n\nafter');
    assert.equal(segs.length, 2);
    assert.ok(segs[0]!.kind === 'ui' && segs[0]!.nodes.length === 2);
    assert.deepEqual(segs[1], { kind: 'markdown', text: 'after' });
  });

  it('upgrades markdown around a ```ui block too', () => {
    const segs = parseRich(`| a |\n|---|\n| 1 |\n\n${FENCE}ui\n{"type":"Markdown","props":{"text":"x"}}\n${FENCE}`);
    assert.deepEqual(
      segs?.map((s) => (s.kind === 'ui' ? s.source : s.kind)),
      ['auto', 'block'],
    );
  });

  it('is deterministic', () => {
    assert.deepEqual(parseRich(PROD_DB_CHANGE_MARKDOWN), parseRich(PROD_DB_CHANGE_MARKDOWN));
  });
});

describe('upgradeText: Before / After', () => {
  it('upgrades the real prod DB change message to one BeforeAfter, keeping the rest as markdown', () => {
    const segs = parseRich(PROD_DB_CHANGE_MARKDOWN)!;
    assert.equal(segs.length, 3);
    assert.deepEqual(segs[0], {
      kind: 'markdown',
      text: 'Done. I enabled the CoinDesk feed and added Bloomberg Markets and U.Today.',
    });
    const node = onlyNode(segs, 1);
    assert.equal(node.type, 'BeforeAfter');
    const p = node.props as BeforeAfterProps;
    assert.equal(p.before.label, 'Before');
    assert.equal(p.before.note, 'No Bloomberg Markets or U.Today rows');
    assert.equal(p.after.label, 'After');
    assert.deepEqual(
      p.after.table!.columns.map((c) => [c.key, c.kind]),
      [
        ['id', 'id'],
        ['label', undefined],
        ['enabled', 'bool'],
        ['tags', 'tags'],
        ['pack', undefined],
      ],
    );
    assert.deepEqual(p.before.table!.rows[0]!.cells, {
      id: 'fd5409e8-3c1b-4f7a-9d2e-0b6c8a51e9a1',
      label: 'CoinDesk Test',
      enabled: false,
      tags: [],
      pack: 'Crypto',
    });
    const rows = p.after.table!.rows;
    assert.deepEqual(
      rows.map((r) => [r.cells.label, r.mark, r.changed]),
      [
        ['CoinDesk', 'changed', ['label', 'enabled', 'tags']],
        ['Bloomberg Markets', 'added', undefined],
        ['U.Today', 'added', undefined],
      ],
    );
    assert.deepEqual(rows[1]!.cells.tags, ['picks_only']);
    // The stat and status lines are not tables: they stay markdown, nothing is lost.
    const tail = segs[2]!;
    assert.ok(tail.kind === 'markdown');
    assert.match(tail.text, /^RSS feeds in prod: 12, all enabled\./);
    assert.match(tail.text, /\(unconfirmed\)/);
    assert.match(tail.text, /\(warning\)/);
    assert.match(tail.text, /Want me to watch the next monitor pass\?$/);
  });

  it('accepts heading labels and a note line under the before table', () => {
    const md = '### Before\n\n| k | v |\n|---|---|\n| a | 1 |\n\nOnly one row.\n\n### After:\n\n| k | v |\n|---|---|\n| a | 2 |\n| b | 3 |';
    const p = onlyNode(upgradeText(md)).props as BeforeAfterProps;
    assert.equal(p.before.note, 'Only one row.');
    assert.deepEqual(
      p.after.table!.rows.map((r) => r.mark),
      ['changed', 'added'],
    );
  });

  it('marks before rows missing after as removed', () => {
    const md = 'Before:\n| k | v |\n|---|---|\n| a | 1 |\n| b | 2 |\nAfter:\n| k | v |\n|---|---|\n| a | 1 |';
    const p = onlyNode(upgradeText(md)).props as BeforeAfterProps;
    assert.deepEqual(
      p.after.table!.rows.map((r) => [r.cells.k, r.mark]),
      [
        ['a', undefined],
        ['b', 'removed'],
      ],
    );
  });

  it('falls back to two plain tables when the shape is not clearly before/after', () => {
    const cases = [
      // prose between the before table and the After label
      '**Before**\n\n| k |\n|---|\n| a |\n\nSome text.\n\nMore text.\n\n**After**\n\n| k |\n|---|\n| b |',
      // "Before" used as a word, not a label
      'Before you run this, check:\n\n| k |\n|---|\n| a |\n\n**After**\n\n| k |\n|---|\n| b |',
    ];
    for (const md of cases) {
      const segs = upgradeText(md);
      const nodes = segs.flatMap((s) => (s.kind === 'ui' ? s.nodes : []));
      assert.deepEqual(
        nodes.map((n) => n.type),
        ['Table', 'Table'],
        md,
      );
      // Every prose line survives.
      const prose = segs.filter((s) => s.kind === 'markdown').map((s) => (s as { text: string }).text).join('\n');
      for (const line of md.split('\n').filter((l) => l.trim() && !l.includes('|'))) assert.ok(prose.includes(line), line);
    }
  });

  it('leaves a lone After label alone', () => {
    const segs = upgradeText('**After**\n\n| k |\n|---|\n| b |');
    assert.deepEqual(segs[0], { kind: 'markdown', text: '**After**' });
    assert.equal(onlyNode(segs, 1).type, 'Table');
  });
});
