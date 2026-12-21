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

// ---- Figma canvases (F5): imported nodes are read-only, the user's own marks are not -----------------------------
const fig = (id, type, x, y, w, h, parentId = null, props = {}) => node(id, type, x, y, w, h, parentId, { figma: true, figmaId: id, figmaType: type, ...props });
const HASH = 'a'.repeat(64);

test('figma nodes are read-only: update, move, remove, reparent and drag positions skip them', () => {
  const s = scene([fig('F', 'FRAME', 0, 0, 200, 200, null, { fill: '#fff' }), fig('t', 'TEXT', 10, 10, 50, 20, 'F', { text: 'Hi', color: '#000' }), node('mine', 'RECT', 5, 5, 20, 20, 'F', { fill: '#f00', local: true })]);
  const before = JSON.stringify(s.list);
  assert.equal(s.update('F', { x: 50, name: 'renamed', props: { fill: '#000' } }), false);
  assert.equal(s.move(['F', 't'], 30, 30), false);
  assert.equal(s.remove(['F', 't']), false);
  assert.equal(s.reparent(['t'], null), false);
  s.setPositions(new Map([['F', { x: 0, y: 0 }]]), 40, 40);
  assert.equal(JSON.stringify(s.list), before);
  assert.equal(s.fixed('F'), true); assert.equal(s.fixed('mine'), false);
  assert.equal(s.update('mine', { x: 9 }), true, 'a local annotation stays editable');
  assert.equal(s.get('mine').x, 9);
  assert.equal(s.remove(['mine']), true);
  assert.equal(s.has('mine'), false); assert.equal(s.has('F'), true);
});

test('a node added on a figma canvas is marked local (so an Update keeps it); on a plain canvas it is not', () => {
  const s = scene([fig('F', 'FRAME', 0, 0, 200, 200)]);
  assert.equal(s.add({ type: 'TEXT', name: 'note', x: 5, y: 5, w: 0, h: 0, props: { text: 'x' } }).props.local, true);
  const plain = scene([node('a', 'FRAME', 0, 0, 10, 10)]);
  assert.equal(plain.add({ type: 'RECT', name: 'r', x: 0, y: 0, w: 5, h: 5 }).props.local, undefined);
});

test('a figma scene round-trips untouched through undo (history is rebuilt from lists)', () => {
  const s = scene([fig('F', 'FRAME', 0, 0, 200, 200), fig('i', 'IMAGE', 0, 0, 50, 50, 'F', { assetHash: HASH, assetExt: 'png' })]);
  const base = s.begin();
  s.add({ type: 'RECT', name: 'r', x: 1, y: 1, w: 5, h: 5, parentId: 'F' });
  assert.equal(s.commit(base), true);
  s.undo();
  assert.deepEqual(s.list, base);
});

test('image assets: named by hash, placeholder until the host delivers the bytes, then drawn', () => {
  const s = scene([fig('F', 'FRAME', 0, 0, 200, 200), fig('i', 'IMAGE', 0, 0, 50, 50, 'F', { assetHash: HASH, assetExt: 'png' }), fig('j', 'IMAGE', 60, 0, 50, 50, 'F', { assetHash: 'b'.repeat(64) })]);
  assert.deepEqual(s.assetNodes(), [['i', HASH], ['j', 'b'.repeat(64)]]);
  const fills = (id) => s.graph.getNode(id).fills;
  assert.equal(fills('i')[0].type, 'SOLID', 'a placeholder, not blank');
  const png = Uint8Array.from(Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==', 'base64'));
  assert.equal(s.setAsset(HASH, png), 1);
  assert.equal(fills('i')[0].type, 'IMAGE');
  assert.equal(fills('j')[0].type, 'SOLID', 'another hash is still waiting');
  assert.equal(s.setAsset('c'.repeat(64), png), 0, 'bytes nobody names are kept but draw nothing');
  assert.equal(JSON.stringify(s.get('i').props).includes('base64'), false, 'the bytes never enter the saved scene');
});

test('20,000 figma nodes: build, hit-test and a nudge of a local node stay interactive', () => {
  const nodes = [];
  for (let p = 0; p < 20; p++) {
    nodes.push(fig('p' + p, 'FRAME', (p % 5) * 1200, Math.floor(p / 5) * 1200, 1000, 1000, null, { fill: '#fff' }));
    for (let i = 0; i < 999; i++) nodes.push(fig(`p${p}n${i}`, 'RECT', (i % 30) * 30, Math.floor(i / 30) * 30, 25, 25, 'p' + p, { fill: '#123456' }));
  }
  assert.equal(nodes.length, 20000);
  const t0 = performance.now();
  const s = scene(nodes);
  const build = performance.now() - t0;
  const t1 = performance.now();
  for (let i = 0; i < 200; i++) s.hit(1200 * (i % 5) + 15 + (i % 30) * 30, 15);
  const hits = performance.now() - t1;
  assert.equal(s.hit(15, 15), 'p0n0');
  assert.ok(build < 8000, `build ${build | 0}ms`);
  assert.ok(hits < 1500, `200 hits ${hits | 0}ms`);
});

test('a figma canvas with zero nodes still marks new annotations local (flag from the canvas source)', () => {
  const s = new Scene(); s.reset([], { figma: true });
  assert.equal(s.add({ type: 'TEXT', name: 'n', x: 0, y: 0, w: 0, h: 0, props: { text: 'x' } }).props.local, true);
  s.undo(); // history rebuilds the graph: the flag survives
  assert.equal(s.add({ type: 'RECT', name: 'r', x: 0, y: 0, w: 5, h: 5 }).props.local, true);
  s.reset([]); assert.equal(s.add({ type: 'RECT', name: 'r', x: 0, y: 0, w: 5, h: 5 }).props.local, undefined, 'a plain canvas is not marked');
});
