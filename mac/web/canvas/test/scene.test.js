// The editor's document on OpenPencil's graph: taffy auto-layout, hit-testing, edits and history. Runs in Node (the taffy wasm
// loads from disk); text sizing needs the fonts and is covered by the browser e2e.
import test from 'node:test';
import assert from 'node:assert/strict';
import { Scene } from '../src/scene.js';

const node = (id, type, x, y, w, h, parentId = null, props = {}) => ({ id, type, name: id, x, y, w, h, parentId, props });
const scene = (nodes) => { const s = new Scene(); s.reset(nodes); return s; };
const by = (s) => Object.fromEntries(s.list.map((n) => [n.id, n]));

test('layout: vertical stack with padding, gap, stretch and hug (taffy)', () => {
  const l = by(scene([
    node('f', 'FRAME', 0, 0, 200, 0, null, { layout: { mode: 'VERTICAL', gap: 10, padding: [20, 10, 20, 10], counter: 'STRETCH', hugH: true } }),
    node('a', 'RECT', 0, 0, 10, 30, 'f'), node('b', 'RECT', 0, 0, 10, 50, 'f'),
  ]));
  assert.deepEqual([l.a.x, l.a.y, l.a.w, l.a.h], [10, 20, 180, 30]);
  assert.deepEqual([l.b.x, l.b.y, l.b.w], [10, 60, 180]);
  assert.equal(l.f.h, 20 + 30 + 10 + 50 + 20);
});

test('layout: horizontal grow, space-between, centre, absolute child, nested hug', () => {
  const l = by(scene([
    node('f', 'FRAME', 0, 0, 300, 100, null, { layout: { mode: 'HORIZONTAL', gap: 0, counter: 'CENTER' } }),
    node('a', 'RECT', 0, 0, 50, 20, 'f'), node('g', 'RECT', 0, 0, 10, 40, 'f', { grow: 1 }), node('abs', 'RECT', 7, 9, 5, 5, 'f', { absolute: true }),
    node('s', 'FRAME', 0, 0, 100, 10, null, { layout: { mode: 'HORIZONTAL', primary: 'SPACE_BETWEEN' } }),
    node('s1', 'RECT', 0, 0, 20, 10, 's'), node('s2', 'RECT', 0, 0, 20, 10, 's'),
    node('outer', 'FRAME', 0, 0, 0, 0, null, { layout: { mode: 'VERTICAL', hugW: true, hugH: true, padding: 5 } }),
    node('inner', 'FRAME', 0, 0, 0, 0, 'outer', { layout: { mode: 'HORIZONTAL', hugW: true, hugH: true, gap: 2 } }),
    node('i1', 'RECT', 0, 0, 10, 10, 'inner'), node('i2', 'RECT', 0, 0, 10, 20, 'inner'),
  ]));
  assert.equal(l.g.w, 250); assert.equal(l.g.x, 50);
  assert.equal(l.a.y, 40); assert.equal(l.g.y, 30);
  assert.deepEqual([l.abs.x, l.abs.y], [7, 9]);
  assert.equal(l.s2.x, 80);
  assert.deepEqual([l.inner.w, l.inner.h], [22, 20]);
  assert.deepEqual([l.outer.w, l.outer.h], [32, 30]);
});

test('layout is idempotent, so a laid-out scene round-trips unchanged', () => {
  const s = scene([node('f', 'FRAME', 3, 4, 200, 0, null, { layout: { mode: 'VERTICAL', gap: 6, hugH: true } }), node('a', 'RECT', 0, 0, 10, 30, 'f')]);
  const once = s.list;
  assert.deepEqual(scene(once).list, once);
});

test('hit-testing (OpenPencil): topmost, nested, clipped, groups atomic, hidden and locked skipped', () => {
  const s = scene([
    node('f', 'FRAME', 0, 0, 100, 100, null, { fill: '#fff' }), node('r1', 'RECT', 10, 10, 50, 50, 'f', { fill: '#111' }), node('r2', 'RECT', 30, 30, 50, 50, 'f', { fill: '#222' }),
    node('over', 'RECT', 90, 90, 50, 50, 'f', { fill: '#333' }),
    node('g', 'GROUP', 200, 0, 60, 60), node('gc', 'RECT', 0, 0, 20, 20, 'g', { fill: '#444' }),
    node('hid', 'RECT', 400, 0, 20, 20, null, { visible: false, fill: '#555' }), node('lock', 'RECT', 500, 0, 20, 20, null, { locked: true, fill: '#666' }),
  ]);
  assert.equal(s.hit(40, 40), 'r2');
  assert.equal(s.hit(15, 15), 'r1');
  assert.equal(s.hit(95, 5), 'f');
  assert.equal(s.hit(120, 120), null, 'a child clipped by its frame cannot be hit outside it');
  assert.equal(s.hit(210, 10), 'g');
  assert.equal(s.hit(410, 10), null); assert.equal(s.hit(510, 10), null);
  assert.equal(s.frameAt(40, 40), 'f'); assert.equal(s.frameAt(300, 300), null);
});

test('marquee: whole frame when covered, children when partly', () => {
  const s = scene([node('f', 'FRAME', 0, 0, 100, 100), node('a', 'RECT', 10, 10, 20, 20, 'f'), node('b', 'RECT', 60, 60, 20, 20, 'f'), node('o', 'RECT', 300, 300, 10, 10)]);
  assert.deepEqual(s.marquee(-10, -10, 400, 400).sort(), ['f', 'o']);
  assert.deepEqual(s.marquee(0, 0, 40, 40), ['a']);
  assert.deepEqual(s.marquee(1000, 1000, 5, 5), []);
});

test('edits and undo/redo: move, delete with descendants, reparent keeps position', () => {
  const s = scene([node('f', 'FRAME', 100, 100, 200, 200), node('a', 'RECT', 10, 10, 20, 20, 'f'), node('b', 'RECT', 0, 0, 20, 20)]);
  let base = s.begin();
  s.move(['a', 'b'], 5, 5); s.commit(base);
  assert.deepEqual([s.get('a').x, s.get('b').x], [15, 5]);
  s.undo(); assert.equal(s.get('a').x, 10); s.redo(); assert.equal(s.get('a').x, 15);
  base = s.begin();
  assert.equal(s.reparent(['b'], 'f'), true); s.commit(base);
  assert.deepEqual([s.get('b').parentId, s.rect('b').x, s.rect('b').y], ['f', 5, 5]);
  assert.deepEqual([s.get('b').x, s.get('b').y], [-95, -95]);
  base = s.begin(); s.remove(['f']); s.commit(base);
  assert.equal(s.size, 0);
  s.undo(); assert.equal(s.size, 3);
  assert.equal(s.reparent(['f'], 'a'), false, 'a node cannot move into its own descendant');
});

test('moving a child of an auto-layout frame is a no-op (the layout owns it)', () => {
  const s = scene([node('f', 'FRAME', 0, 0, 100, 100, null, { layout: { mode: 'HORIZONTAL' } }), node('a', 'RECT', 0, 0, 10, 10, 'f')]);
  assert.equal(s.move(['a'], 20, 20), false);
});

test('a gesture is one history entry; a cancelled one leaves none', () => {
  const s = scene([node('a', 'RECT', 0, 0, 10, 10)]);
  let base = s.begin();
  s.setPositions(new Map([['a', { x: 0, y: 0 }]]), 1, 0); s.setPositions(new Map([['a', { x: 0, y: 0 }]]), 2, 0);
  assert.equal(s.canUndo, false);
  assert.equal(s.commit(base), true);
  s.undo(); assert.equal(s.get('a').x, 0);
  base = s.begin(); s.setPositions(new Map([['a', { x: 0, y: 0 }]]), 9, 0); s.restore(base);
  assert.equal(s.get('a').x, 0); assert.equal(s.canUndo, false);
  assert.equal(s.commit(base), false);
});

test('props edits: merged, null deletes, children follow their parent layout', () => {
  const s = scene([node('f', 'FRAME', 0, 0, 100, 100), node('a', 'RECT', 0, 0, 10, 10, 'f', { fill: '#111' })]);
  s.update('a', { props: { fill: '#222', stroke: '#000' } });
  assert.deepEqual(s.get('a').props, { fill: '#222', stroke: '#000' });
  s.update('a', { props: { stroke: null } });
  assert.deepEqual(s.get('a').props, { fill: '#222' });
  s.update('f', { props: { layout: { mode: 'VERTICAL', padding: 8 } } });
  assert.deepEqual([s.get('a').x, s.get('a').y], [8, 8]);
});

test('1000 nodes: hit and relayout stay fast', () => {
  const nodes = [node('f', 'FRAME', 0, 0, 5000, 5000, null, { fill: '#fff', layout: { mode: 'VERTICAL', gap: 1 } })];
  for (let i = 0; i < 1000; i++) nodes.push(node('n' + i, 'RECT', 0, 0, 10, 5, 'f', { fill: '#123456' }));
  const t = performance.now();
  const s = scene(nodes);
  for (let i = 0; i < 100; i++) s.hit(5, i * 6 + 2);
  assert.ok(performance.now() - t < 1500, `took ${performance.now() - t}ms`);
  assert.equal(s.hit(5, 2), 'n0');
});
