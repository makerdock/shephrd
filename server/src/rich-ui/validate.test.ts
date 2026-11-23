import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import type { UiNode } from '@shephrd/shared';
import { LIMITS, coerceCell, normalizeBeforeAfter, validateBlock, validateNode } from './validate.ts';

function nodes(raw: unknown): UiNode[] {
  const r = validateBlock(raw);
  assert.ok('nodes' in r, `expected nodes, got ${JSON.stringify(r)}`);
  return r.nodes;
}

describe('validateNode: every catalog type', () => {
  const valid: UiNode[] = [
    {
      type: 'Table',
      props: {
        title: 'T',
        columns: [{ key: 'a', label: 'A', kind: 'mono', align: 'trailing' }],
        rows: [{ cells: { a: 'x' }, mark: 'added', changed: ['a'] }],
        note: 'n',
      },
    },
    { type: 'KeyValue', props: { title: 'KV', items: [{ key: 'k', value: 1, kind: 'number', tone: 'info' }] } },
    { type: 'Stat', props: { label: 'L', value: 3, unit: 'ms', detail: 'd', delta: '+1', tone: 'success' } },
    { type: 'StatusList', props: { title: 'S', items: [{ text: 't', status: 'running', detail: 'd' }] } },
    { type: 'Callout', props: { tone: 'warning', title: 'C', text: '**md**' } },
    { type: 'Card', props: { title: 'C', subtitle: 's', tone: 'neutral' }, children: [{ type: 'Markdown', props: { text: 'hi' } }] },
    { type: 'Row', props: {}, children: [{ type: 'Stat', props: { label: 'a', value: '1' } }] },
    { type: 'Code', props: { code: '+a\n-b', language: 'diff', title: 't', path: 'p.ts' } },
    { type: 'Markdown', props: { text: 'hello' } },
    { type: 'PRRef', props: { url: 'https://github.com/o/r/pull/1', title: 'PR', state: 'merged', additions: 3, deletions: 1 } },
    { type: 'SessionRef', props: { name: 'rui-1', branch: 'rui/rui-1', tabId: 'w1:t2', status: 'working' } },
  ];
  for (const n of valid) {
    it(`keeps a valid ${n.type} as is`, () => {
      assert.deepEqual(validateNode(n), n);
    });
  }

  it('keeps a valid BeforeAfter and fills marks', () => {
    const n = validateNode({
      type: 'BeforeAfter',
      props: {
        before: { label: 'B', items: [{ key: 'k', value: 'v' }], text: 'x' },
        after: { label: 'A', note: 'n' },
      },
    });
    assert.deepEqual(n, {
      type: 'BeforeAfter',
      props: { before: { label: 'B', items: [{ key: 'k', value: 'v' }], text: 'x' }, after: { label: 'A', note: 'n' } },
    });
  });
});

describe('validateNode: leniency and fallbacks', () => {
  it('turns an unknown type into Markdown with its text', () => {
    assert.deepEqual(validateNode({ type: 'Chart', props: { text: 'a chart' } }), { type: 'Markdown', props: { text: 'a chart' } });
  });

  it('turns an unknown type without text into a fenced JSON dump', () => {
    const n = validateNode({ type: 'Chart', props: { series: [1] } });
    assert.equal(n.type, 'Markdown');
    assert.match((n.props as { text: string }).text, /^```json\n[\s\S]*"Chart"[\s\S]*\n```$/);
  });

  it('turns bad required props into a fallback', () => {
    assert.equal(validateNode({ type: 'Stat', props: { label: 'x' } }).type, 'Markdown');
    assert.equal(validateNode({ type: 'Code', props: {} }).type, 'Markdown');
    assert.equal(validateNode({ type: 'Table', props: { rows: 'nope' } }).type, 'Markdown');
    assert.equal(validateNode({ type: 'PRRef', props: { title: 'no url' } }).type, 'Markdown');
  });

  it('drops wrong optional props and defaults required enums', () => {
    assert.deepEqual(validateNode({ type: 'Stat', props: { label: 'a', value: 1, tone: 'purple', unit: {} } }), {
      type: 'Stat',
      props: { label: 'a', value: 1 },
    });
    assert.deepEqual(validateNode({ type: 'Callout', props: { tone: 'loud', text: 'x' } }), {
      type: 'Callout',
      props: { tone: 'neutral', text: 'x' },
    });
  });

  it('accepts inline props and bare strings', () => {
    assert.deepEqual(validateNode({ type: 'Stat', label: 'a', value: 2 }), { type: 'Stat', props: { label: 'a', value: 2 } });
    assert.deepEqual(validateNode('plain'), { type: 'Markdown', props: { text: 'plain' } });
  });

  it('normalizes Checklist to StatusList, including done/checked booleans', () => {
    assert.deepEqual(
      validateNode({ type: 'Checklist', props: { items: [{ text: 'a', done: true }, { text: 'b', checked: false }, { text: 'c', status: 'error' }, 'd'] } }),
      {
        type: 'StatusList',
        props: {
          items: [
            { text: 'a', status: 'done' },
            { text: 'b', status: 'todo' },
            { text: 'c', status: 'error' },
            { text: 'd', status: 'todo' },
          ],
        },
      },
    );
  });

  it('accepts string columns, bare-object rows and array rows, and derives columns', () => {
    const n = validateNode({ type: 'Table', props: { columns: ['a', 'b'], rows: [{ a: 1, b: 2 }, [3, 4]] } });
    assert.deepEqual(n, {
      type: 'Table',
      props: { columns: [{ key: 'a' }, { key: 'b' }], rows: [{ cells: { a: 1, b: 2 } }, { cells: { a: 3, b: 4 } }] },
    });
    const d = validateNode({ type: 'Table', props: { rows: [{ x: 'y' }] } });
    assert.deepEqual(d, { type: 'Table', props: { columns: [{ key: 'x' }], rows: [{ cells: { x: 'y' } }] } });
  });

  it('coerces cells only where the kind says so', () => {
    const n = validateNode({
      type: 'Table',
      props: {
        columns: [{ key: 'b', kind: 'bool' }, { key: 't', kind: 'tags' }, { key: 's' }],
        rows: [{ cells: { b: 't', t: '{a,b}', s: 't' } }, { cells: { b: 'no', t: '{}', s: '{a}' } }],
      },
    });
    assert.deepEqual(
      (n.props as { rows: unknown[] }).rows,
      [{ cells: { b: true, t: ['a', 'b'], s: 't' } }, { cells: { b: false, t: [], s: '{a}' } }],
    );
    assert.equal(coerceCell('maybe', 'bool'), 'maybe');
    assert.equal(coerceCell(1, 'bool'), true);
    assert.equal(coerceCell('1', 'number'), '1');
  });

  it('stringifies non-Cell values', () => {
    const n = validateNode({ type: 'KeyValue', props: { items: [{ key: 'o', value: { a: 1 } }] } });
    assert.equal(typeof (n.props as { items: { value: unknown }[] }).items[0]!.value, 'string');
  });
});

describe('validateBlock', () => {
  it('rejects a root that is not a node or an array', () => {
    assert.ok('error' in validateBlock(42));
    assert.ok('error' in validateBlock('text'));
    assert.ok('error' in validateBlock(null));
    assert.ok('error' in validateBlock([]));
  });

  it('falls back on an unknown root type', () => {
    assert.deepEqual(nodes({ type: 'Nope', props: { text: 'hi' } }), [{ type: 'Markdown', props: { text: 'hi' } }]);
  });

  it('replaces an unknown nested node while its siblings survive', () => {
    const [card] = nodes({
      type: 'Card',
      children: [{ type: 'Stat', props: { label: 'a', value: 1 } }, { type: 'Mystery', props: { title: 'm' } }, { type: 'Markdown', props: { text: 'z' } }],
    });
    assert.ok(card && card.type === 'Card');
    assert.deepEqual(card.children.map((c) => c.type), ['Stat', 'Markdown', 'Markdown']);
    assert.deepEqual(card.children[1], { type: 'Markdown', props: { text: 'm' } });
  });
});

describe('limits', () => {
  it('replaces nodes deeper than the depth limit', () => {
    let raw: unknown = { type: 'Markdown', props: { text: 'leaf' } };
    for (let i = 0; i < LIMITS.depth; i++) raw = { type: 'Card', children: [raw] };
    // depth + 1 levels: the leaf sits one level too deep.
    let n = nodes(raw)[0]!;
    for (let i = 1; i < LIMITS.depth; i++) {
      assert.equal(n.type, 'Card');
      n = (n as { children: UiNode[] }).children[0]!;
    }
    assert.equal(n.type, 'Card');
    const tooDeep = (n as { children: UiNode[] }).children[0]!;
    assert.equal(tooDeep.type, 'Markdown');
    assert.match((tooDeep.props as { text: string }).text, /nested deeper/);
  });

  it('rejects a block over the node budget', () => {
    const many = Array.from({ length: LIMITS.nodes + 1 }, () => ({ type: 'Markdown', props: { text: 'x' } }));
    const r = validateBlock(many);
    assert.ok('error' in r && /more than 200 nodes/.test(r.error));
    assert.ok('nodes' in validateBlock(many.slice(1)));
  });

  it('cuts rows and columns and notes the cut', () => {
    const columns = Array.from({ length: 40 }, (_, i) => `c${i}`);
    const rows = Array.from({ length: 600 }, (_, i) => ({ c0: i }));
    const n = validateNode({ type: 'Table', props: { columns, rows, note: 'n' } });
    const p = n.props as { columns: unknown[]; rows: unknown[]; note: string };
    assert.equal(p.columns.length, LIMITS.columns);
    assert.equal(p.rows.length, LIMITS.rows);
    assert.equal(p.note, 'n Showing the first 500 of 600 rows.');
  });

  it('trims long strings', () => {
    const n = validateNode({ type: 'Markdown', props: { text: 'a'.repeat(5000) } });
    const text = (n.props as { text: string }).text;
    assert.equal(text.length, LIMITS.string);
    assert.ok(text.endsWith('…'));
  });
});

describe('normalizeBeforeAfter', () => {
  const columns = [{ key: 'id' }, { key: 'v' }];
  it('marks added, changed and removed rows on rowKey', () => {
    const out = normalizeBeforeAfter({
      before: { table: { columns, rows: [{ cells: { id: 1, v: 'a' } }, { cells: { id: 2, v: 'b' } }, { cells: { id: 3, v: 'c' } }] } },
      after: { table: { columns, rows: [{ cells: { id: 1, v: 'a' }, mark: 'added' }, { cells: { id: 2, v: 'B' } }, { cells: { id: 4, v: 'd' } }] } },
    });
    assert.deepEqual(out.after.table?.rows, [
      { cells: { id: 1, v: 'a' } },
      { cells: { id: 2, v: 'B' }, mark: 'changed', changed: ['v'] },
      { cells: { id: 4, v: 'd' }, mark: 'added' },
      { cells: { id: 3, v: 'c' }, mark: 'removed' },
    ]);
  });

  it('does not mark equal values spelled differently as changed', () => {
    const cols = [{ key: 'id' }, { key: 'on' }, { key: 'tags' }, { key: 'empty' }];
    const out = normalizeBeforeAfter({
      before: { table: { columns: cols, rows: [{ cells: { id: 1, on: 't', tags: '{a,b}', empty: '{}' } }, { cells: { id: 2, on: 'no', tags: ['x'], empty: null } }] } },
      after: { table: { columns: cols, rows: [{ cells: { id: 1, on: true, tags: ['a', 'b'], empty: [] } }, { cells: { id: 2, on: 'False', tags: '{x}', empty: null } }] } },
    });
    assert.deepEqual(out.after.table?.rows.map((r) => r.mark), [undefined, undefined]);
    const flipped = normalizeBeforeAfter({
      before: { table: { columns: cols, rows: [{ cells: { id: 1, on: 'yes' } }] } },
      after: { table: { columns: cols, rows: [{ cells: { id: 1, on: 'f' } }] } },
    });
    assert.deepEqual(flipped.after.table?.rows[0], { cells: { id: 1, on: 'f' }, mark: 'changed', changed: ['on'] });
  });

  it('matches by index when the rowKey column is missing', () => {
    const out = normalizeBeforeAfter({
      rowKey: 'nope',
      before: { table: { columns, rows: [{ cells: { id: 1, v: 'a' } }, { cells: { id: 2, v: 'b' } }, { cells: { id: 3, v: 'c' } }] } },
      after: { table: { columns, rows: [{ cells: { id: 1, v: 'a' } }, { cells: { id: 5, v: 'b' } }] } },
    });
    assert.deepEqual(out.after.table?.rows, [
      { cells: { id: 1, v: 'a' } },
      { cells: { id: 5, v: 'b' }, mark: 'changed', changed: ['id'] },
      { cells: { id: 3, v: 'c' }, mark: 'removed' },
    ]);
  });

  it('matches by index when keys repeat, and never throws', () => {
    const out = normalizeBeforeAfter({
      before: { table: { columns, rows: [{ cells: { id: 1, v: 'a' } }, { cells: { id: 1, v: 'b' } }] } },
      after: { table: { columns, rows: [{ cells: { id: 1, v: 'a' } }, { cells: { id: 1, v: 'c' } }, { cells: { id: 2, v: 'd' } }] } },
    });
    assert.deepEqual(out.after.table?.rows, [
      { cells: { id: 1, v: 'a' } },
      { cells: { id: 1, v: 'c' }, mark: 'changed', changed: ['v'] },
      { cells: { id: 2, v: 'd' }, mark: 'added' },
    ]);
    const empty = normalizeBeforeAfter({ before: { table: { columns: [], rows: [] } }, after: { table: { columns: [], rows: [] } } });
    assert.deepEqual(empty.after.table?.rows, []);
  });

  it('uses an explicit rowKey', () => {
    const out = normalizeBeforeAfter({
      rowKey: 'v',
      before: { table: { columns, rows: [{ cells: { id: 1, v: 'a' } }] } },
      after: { table: { columns, rows: [{ cells: { id: 9, v: 'a' } }] } },
    });
    assert.deepEqual(out.after.table?.rows, [{ cells: { id: 9, v: 'a' }, mark: 'changed', changed: ['id'] }]);
  });

  it('leaves sides without tables alone', () => {
    const p = { before: { text: 'x' }, after: { text: 'y' } };
    assert.equal(normalizeBeforeAfter(p), p);
  });
});
