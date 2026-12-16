import test from 'node:test';
import assert from 'node:assert/strict';
import { parseScene, serializeScene, SceneError } from '../src/codec.js';
import { Scene } from '../src/scene.js';
import { relayout } from '../src/layout.js';
import { wrapText } from '../src/text.js';
import { exportSvg } from '../src/svg.js';

const node = (id, type, x, y, w, h, parentId = null, props = {}) => ({ id, type, name: id, x, y, w, h, parentId, props });
const scene = (nodes) => { const s = new Scene(); s.reset(nodes); return s; };
const measure = (s) => s.length * 8;

test('codec: round-trips, keeps unknown props and order', () => {
  const src = { schemaVersion: 1, version: 7, nodes: [
    node('a', 'FRAME', 0, 0, 100, 100, null, { fill: '#fff', layout: { mode: 'VERTICAL', gap: 4 }, future: { x: [1, 2] } }),
    node('b', 'TEXT', 1.5, 2, 50, 20, 'a', { text: 'hi' }),
  ] };
  const parsed = parseScene(JSON.stringify(src));
  assert.equal(parsed.version, 7);
  assert.deepEqual(serializeScene(parsed.nodes, parsed.version), src);
  const again = parseScene(serializeScene(parsed.nodes, parsed.version));
  assert.deepEqual(again.nodes, parsed.nodes);
});

test('codec: rejects malformed scenes with a SceneError', () => {
  const bad = [
    '{', '[]', { schemaVersion: 2, nodes: [] }, { schemaVersion: 1 },
    { schemaVersion: 1, nodes: [{ id: 'a', type: 'BLOB' }] },
    { schemaVersion: 1, nodes: [{ id: 'a', type: 'RECT', x: 'no' }] },
    { schemaVersion: 1, nodes: [{ id: 'a', type: 'RECT', x: Infinity }] },
    { schemaVersion: 1, nodes: [{ id: 'a', type: 'RECT' }, { id: 'a', type: 'RECT' }] },
    { schemaVersion: 1, nodes: [{ type: 'RECT' }] },
    { schemaVersion: 1, nodes: [{ id: 'a', type: 'RECT', props: [] }] },
  ];
  for (const b of bad) assert.throws(() => parseScene(b), SceneError, JSON.stringify(b));
});

test('codec: fills defaults, repairs orphans and cycles', () => {
  const { nodes } = parseScene({ schemaVersion: 1, nodes: [
    { id: 'a', type: 'FRAME', parentId: 'b' }, { id: 'b', type: 'FRAME', parentId: 'a' }, { id: 'c', type: 'RECT', parentId: 'gone', w: -5 }, { id: 'd', type: 'RECT', parentId: 'd' },
  ] });
  assert.equal(nodes.find((n) => n.id === 'c').parentId, null);
  assert.equal(nodes.find((n) => n.id === 'c').w, 0);
  assert.equal(nodes.find((n) => n.id === 'd').parentId, null);
  const s = scene(nodes); // no cycle: indexing terminates and reaches both
  assert.equal(s.ix.abs.size, 4);
});

test('layout: vertical stack with padding, gap, stretch and hug', () => {
  const l = relayout([
    node('f', 'FRAME', 0, 0, 200, 0, null, { layout: { mode: 'VERTICAL', gap: 10, padding: [20, 10, 20, 10], counter: 'STRETCH', hugH: true } }),
    node('a', 'RECT', 0, 0, 10, 30, 'f'), node('b', 'RECT', 0, 0, 10, 50, 'f'),
  ]);
  const by = Object.fromEntries(l.map((n) => [n.id, n]));
  assert.deepEqual([by.a.x, by.a.y, by.a.w, by.a.h], [10, 20, 180, 30]);
  assert.deepEqual([by.b.x, by.b.y, by.b.w], [10, 60, 180]);
  assert.equal(by.f.h, 20 + 30 + 10 + 50 + 20);
});

test('layout: horizontal grow, space-between, centre, absolute child, nested hug', () => {
  const l = relayout([
    node('f', 'FRAME', 0, 0, 300, 100, null, { layout: { mode: 'HORIZONTAL', gap: 0, counter: 'CENTER' } }),
    node('a', 'RECT', 0, 0, 50, 20, 'f'), node('g', 'RECT', 0, 0, 10, 40, 'f', { grow: 1 }), node('abs', 'RECT', 7, 9, 5, 5, 'f', { absolute: true }),
    node('s', 'FRAME', 0, 0, 100, 10, null, { layout: { mode: 'HORIZONTAL', primary: 'SPACE_BETWEEN' } }),
    node('s1', 'RECT', 0, 0, 20, 10, 's'), node('s2', 'RECT', 0, 0, 20, 10, 's'),
    node('outer', 'FRAME', 0, 0, 0, 0, null, { layout: { mode: 'VERTICAL', hugW: true, hugH: true, padding: 5 } }),
    node('inner', 'FRAME', 0, 0, 0, 0, 'outer', { layout: { mode: 'HORIZONTAL', hugW: true, hugH: true, gap: 2 } }),
    node('i1', 'RECT', 0, 0, 10, 10, 'inner'), node('i2', 'RECT', 0, 0, 10, 20, 'inner'),
  ]);
  const by = Object.fromEntries(l.map((n) => [n.id, n]));
  assert.equal(by.g.w, 250); assert.equal(by.g.x, 50);
  assert.equal(by.a.y, 40); assert.equal(by.g.y, 30);
  assert.deepEqual([by.abs.x, by.abs.y], [7, 9]);
  assert.equal(by.s2.x, 80);
  assert.deepEqual([by.inner.w, by.inner.h], [22, 20]);
  assert.deepEqual([by.outer.w, by.outer.h], [32, 30]);
});

test('layout is idempotent, so a laid-out scene round-trips unchanged', () => {
  const s = scene([node('f', 'FRAME', 3, 4, 200, 0, null, { layout: { mode: 'VERTICAL', gap: 6, hugH: true } }), node('a', 'RECT', 0, 0, 10, 30, 'f')]);
  const once = serializeScene(s.list);
  const s2 = scene(parseScene(once).nodes);
  assert.deepEqual(serializeScene(s2.list), once);
});

test('hit-testing: topmost, nested, clipped, groups atomic, hidden and locked skipped', () => {
  const s = scene([
    node('f', 'FRAME', 0, 0, 100, 100), node('r1', 'RECT', 10, 10, 50, 50, 'f'), node('r2', 'RECT', 30, 30, 50, 50, 'f'),
    node('over', 'RECT', 90, 90, 50, 50, 'f'),
    node('g', 'GROUP', 200, 0, 60, 60), node('gc', 'RECT', 0, 0, 20, 20, 'g'),
    node('hid', 'RECT', 400, 0, 20, 20, null, { visible: false }), node('lock', 'RECT', 500, 0, 20, 20, null, { locked: true }),
  ]);
  assert.equal(s.hit(40, 40), 'r2');
  assert.equal(s.hit(15, 15), 'r1');
  assert.equal(s.hit(95, 5), 'f');
  assert.equal(s.hit(120, 120), null, 'a child clipped by its frame cannot be hit outside it');
  assert.equal(s.hit(210, 10), 'g');
  assert.equal(s.hit(250, 50), null, 'a group has no hit area of its own');
  assert.equal(s.hit(410, 10), null); assert.equal(s.hit(510, 10), null);
  assert.equal(s.hit(40, 40, new Set(['r2'])), 'r1');
  assert.equal(s.frameAt(40, 40), 'f'); assert.equal(s.frameAt(300, 300), null);
});

test('marquee: whole frame when covered, children when partly', () => {
  const s = scene([node('f', 'FRAME', 0, 0, 100, 100), node('a', 'RECT', 10, 10, 20, 20, 'f'), node('b', 'RECT', 60, 60, 20, 20, 'f'), node('o', 'RECT', 300, 300, 10, 10)]);
  assert.deepEqual(s.marquee(-10, -10, 400, 400).sort(), ['f', 'o']);
  assert.deepEqual(s.marquee(0, 0, 40, 40), ['a']);
  assert.deepEqual(s.marquee(1000, 1000, 5, 5), []);
});

test('edits and undo/redo: move, nudge, delete with descendants, reparent keeps position', () => {
  const s = scene([node('f', 'FRAME', 100, 100, 200, 200), node('a', 'RECT', 10, 10, 20, 20, 'f'), node('b', 'RECT', 0, 0, 20, 20)]);
  s.move(['a', 'b'], 5, 5);
  assert.deepEqual([s.get('a').x, s.get('b').x], [15, 5]);
  s.undo(); assert.equal(s.get('a').x, 10); s.redo(); assert.equal(s.get('a').x, 15);
  assert.equal(s.reparent(['b'], 'f'), true);
  assert.deepEqual([s.get('b').parentId, s.rect('b').x, s.rect('b').y], ['f', 5, 5]);
  assert.deepEqual([s.get('b').x, s.get('b').y], [-95, -95]);
  s.remove(['f']);
  assert.equal(s.size, 0);
  s.undo(); assert.equal(s.size, 3);
  assert.equal(s.reparent(['f'], 'a'), false, 'a node cannot move into its own descendant');
});

test('moving a child of an auto-layout frame is a no-op (the layout owns it)', () => {
  const s = scene([node('f', 'FRAME', 0, 0, 100, 100, null, { layout: { mode: 'HORIZONTAL' } }), node('a', 'RECT', 0, 0, 10, 10, 'f')]);
  assert.equal(s.move(['a'], 20, 20), false);
});

test('live edits do not touch history until committed', () => {
  const s = scene([node('a', 'RECT', 0, 0, 10, 10)]);
  const base = s.list;
  s.move(['a'], 1, 0, { live: true }); s.move(['a'], 1, 0, { live: true });
  assert.equal(s.canUndo, false);
  s.live(base); s.move(['a'], 2, 0, { live: true });
  assert.equal(s.commit(base), true);
  s.undo(); assert.equal(s.get('a').x, 0);
});

test('1000 nodes: index, hit and relayout stay fast', () => {
  const nodes = [node('f', 'FRAME', 0, 0, 5000, 5000, null, { layout: { mode: 'VERTICAL', gap: 1 } })];
  for (let i = 0; i < 1000; i++) nodes.push(node('n' + i, 'RECT', 0, 0, 10, 5, 'f'));
  const t = performance.now();
  const s = scene(nodes);
  for (let i = 0; i < 100; i++) s.hit(5, i * 6 + 2);
  assert.ok(performance.now() - t < 500, `took ${performance.now() - t}ms`);
  assert.equal(s.hit(5, 2), 'n0');
});

test('text wrapping: words, hard newlines, overlong words, no-wrap', () => {
  assert.deepEqual(wrapText('aa bb cc', 40, measure), ['aa bb', 'cc']);
  assert.deepEqual(wrapText('a\n\nb', 100, measure), ['a', '', 'b']);
  assert.deepEqual(wrapText('abcdefghij', 32, measure), ['abcd', 'efgh', 'ij']);
  assert.deepEqual(wrapText('aa bb cc', 0, measure), ['aa bb cc']);
  const huge = 'word '.repeat(50000);
  const t = performance.now(); const lines = wrapText(huge, 400, measure);
  assert.ok(lines.length > 1000 && performance.now() - t < 2000);
});

test('svg export: relative to bounds, escaped, clipped frames, images allowed only as data URLs', () => {
  const s = scene([
    node('f', 'FRAME', 100, 100, 50, 50, null, { fill: '#fff', radius: 4 }),
    node('t', 'TEXT', 5, 5, 400, 20, 'f', { text: 'a <b> & "c"', fontSize: 10 }),
    node('i', 'IMAGE', 0, 0, 10, 10, 'f', { src: 'https://evil.example/x.png' }),
    node('j', 'IMAGE', 0, 0, 10, 10, 'f', { src: 'data:image/png;base64,AAAA' }),
    node('r', 'RECT', 300, 300, 10, 10, null, { fill: 'red" onload="x' }),
  ]);
  const { svg, w, h } = exportSvg(s, ['f'], () => measure);
  assert.equal(w, 50); assert.equal(h, 50);
  assert.match(svg, /a &lt;b&gt; &amp; &quot;c&quot;/);
  assert.match(svg, /clip-path/);
  assert.doesNotMatch(svg, /evil\.example/);
  assert.match(svg, /data:image\/png/);
  const hostile = exportSvg(s, ['r'], () => measure).svg;
  assert.doesNotMatch(hostile, /onload/);
  assert.equal(exportSvg(s, [], () => measure), null);
});
