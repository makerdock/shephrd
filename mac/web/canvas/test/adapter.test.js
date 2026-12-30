import test from 'node:test';
import assert from 'node:assert/strict';
import { graphFromScene, sceneFromGraph, canonicalize, parseColor, propsOf } from '../src/adapter.js';

const PNG = 'data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==';
const fixture = () => ({ schemaVersion: 1, nodes: [
  { id: 'card', type: 'FRAME', name: 'Card', x: 10, y: 20, w: 320, h: 200, parentId: null, props: { fill: '#FFFFFF', radius: 16, stroke: '#DDE3E3', strokeWidth: 2, opacity: 0.9, layout: { mode: 'VERTICAL', gap: 12, padding: [20, 10, 20, 10], primary: 'START', counter: 'STRETCH', hugH: true }, custom: { keep: ['me', 1] } } },
  { id: 'hero', type: 'RECT', name: 'Hero', x: 20, y: 20, w: 280, h: 140, parentId: 'card', props: { fill: '#1B7B80', radius: 10, grow: 1 } },
  { id: 'title', type: 'TEXT', name: 'title', x: 20, y: 160, w: 120.5, h: 24, parentId: 'card', props: { text: 'Weekly digest', fontSize: 22, fontWeight: 700, autoW: true, align: 'center', lineHeight: 1.4 } },
  { id: 'img', type: 'IMAGE', name: 'Photo', x: 0, y: 0, w: 1, h: 1, parentId: 'card', props: { src: PNG, fit: 'contain', absolute: true } },
  { id: 'star', type: 'VECTOR', name: 'Star', x: 400, y: 0, w: 100, h: 100, parentId: null, props: { d: 'M12 2l3 7 7 .6-5.3 4.7z', viewBox: [24, 24], fill: '#D1343A' } },
  { id: 'g', type: 'GROUP', name: 'Group', x: 0, y: 300, w: 50, h: 50, parentId: null, props: { locked: true, visible: false } },
  { id: 'gr', type: 'RECT', name: 'inner', x: 5, y: 5, w: 40, h: 40, parentId: 'g', props: {} },
  { id: 'loose', type: 'TEXT', name: 'note', x: 0, y: 500, w: 0, h: 0, parentId: null, props: { text: 'hi', unknownKey: null } },
] });

test('graphFromScene -> sceneFromGraph is the identity for a canonical scene', () => {
  const s = fixture();
  const g = graphFromScene(s);
  assert.deepEqual(sceneFromGraph(g), s);
  // and again through a second round trip
  assert.deepEqual(sceneFromGraph(graphFromScene(sceneFromGraph(g))), s);
});

test('canonicalize puts parents first, siblings in array order, and is idempotent', () => {
  const s = fixture();
  const shuffled = { ...s, nodes: [s.nodes[2], s.nodes[0], s.nodes[6], s.nodes[1], s.nodes[5], s.nodes[3], s.nodes[4], s.nodes[7]] };
  const out = sceneFromGraph(graphFromScene(shuffled));
  assert.deepEqual(out.nodes.map((n) => n.id), ['card', 'title', 'hero', 'img', 'g', 'gr', 'star', 'loose']);
  assert.deepEqual(sceneFromGraph(graphFromScene(out)), out);
  assert.deepEqual(canonicalize(out.nodes), out.nodes);
});

test('orphans and cycles become root nodes, nothing is dropped', () => {
  const s = { schemaVersion: 1, nodes: [
    { id: 'a', type: 'RECT', name: 'a', x: 0, y: 0, w: 1, h: 1, parentId: 'missing', props: {} },
    { id: 'b', type: 'FRAME', name: 'b', x: 0, y: 0, w: 1, h: 1, parentId: 'c', props: {} },
    { id: 'c', type: 'FRAME', name: 'c', x: 0, y: 0, w: 1, h: 1, parentId: 'b', props: {} },
  ] };
  const out = sceneFromGraph(graphFromScene(s));
  assert.equal(out.nodes.length, 3);
  assert.ok(out.nodes.every((n) => n.parentId === null || out.nodes.some((m) => m.id === n.parentId)));
});

test('native OpenPencil fields follow props', () => {
  const g = graphFromScene(fixture());
  const card = g.getNode('card'), hero = g.getNode('hero'), title = g.getNode('title'), img = g.getNode('img');
  assert.equal(card.type, 'FRAME');
  assert.equal(card.layoutMode, 'VERTICAL');
  assert.equal(card.itemSpacing, 12);
  assert.deepEqual([card.paddingTop, card.paddingRight, card.paddingBottom, card.paddingLeft], [20, 10, 20, 10]);
  assert.equal(card.counterAxisAlign, 'STRETCH');
  assert.equal(card.primaryAxisSizing, 'HUG');
  assert.equal(card.clipsContent, true);
  assert.equal(card.cornerRadius, 16);
  assert.equal(card.strokes[0].weight, 2);
  assert.equal(hero.layoutGrow, 1);
  assert.equal(title.text, 'Weekly digest');
  assert.equal(title.textAutoResize, 'WIDTH_AND_HEIGHT');
  assert.equal(title.textAlignHorizontal, 'CENTER');
  assert.equal(img.layoutPositioning, 'ABSOLUTE');
  assert.equal(img.fills[0].type, 'IMAGE');
  assert.equal(img.fills[0].imageScaleMode, 'FIT');
  assert.ok(g.images.get(img.fills[0].imageHash).length > 20);
  assert.equal(g.getNode('g').visible, false);
  assert.equal(g.getNode('g').locked, true);
  assert.ok(g.getNode('star').vectorNetwork.vertices.length >= 3);
});

test('unknown props round-trip untouched', () => {
  const s = fixture();
  const g = graphFromScene(s);
  assert.deepEqual(propsOf(g).get('card').custom, { keep: ['me', 1] });
});

test('colours', () => {
  assert.deepEqual(parseColor('#fff'), { r: 1, g: 1, b: 1, a: 1 });
  assert.equal(parseColor('#00000080').a, 128 / 255);
  assert.equal(parseColor('red'), null);
  assert.equal(parseColor('url(javascript:1)'), null);
});

test('hostile data does not break a build: bad colours, huge numbers, odd paths and images are ignored', () => {
  const s = { schemaVersion: 1, nodes: [
    { id: 'x', type: 'VECTOR', name: 'v', x: 0, y: 0, w: 10, h: 10, parentId: null, props: { d: 'not a path <script>', fill: 'expression(1)', viewBox: [0, 0] } },
    { id: 'y', type: 'IMAGE', name: 'i', x: 0, y: 0, w: 10, h: 10, parentId: null, props: { src: 'https://evil.example/x.png' } },
    { id: 'z', type: 'TEXT', name: 't', x: 0, y: 0, w: 10, h: 10, parentId: null, props: { text: 5, fontSize: 1e9, opacity: 'x', layout: 3 } },
  ] };
  const out = sceneFromGraph(graphFromScene(s));
  assert.equal(out.nodes.length, 3);
  assert.equal(out.nodes[1].props.src, 'https://evil.example/x.png'); // kept as data, never fetched
});

test('reuse keeps unchanged node objects between snapshots', () => {
  const g = graphFromScene(fixture());
  const a = sceneFromGraph(g);
  const b = sceneFromGraph(g, new Map(a.nodes.map((n) => [n.id, n])));
  assert.ok(a.nodes.every((n, i) => n === b.nodes[i]));
  g.updateNode('hero', { x: 33 });
  const c = sceneFromGraph(g, new Map(b.nodes.map((n) => [n.id, n])));
  assert.notEqual(c.nodes[1], b.nodes[1]);
  assert.equal(c.nodes[0], b.nodes[0]);
});

test('an IMAGE that names an asset keeps only the hash in props; bytes come from opts.assets', () => {
  const hash = 'd'.repeat(64);
  const scene = { schemaVersion: 1, nodes: [{ id: 'i', type: 'IMAGE', name: 'Photo', x: 0, y: 0, w: 10, h: 10, parentId: null, props: { figma: true, assetHash: hash, assetExt: 'png' } }] };
  const assets = new Map();
  let g = graphFromScene(scene, { assets });
  assert.equal(g.getNode('i').fills[0].type, 'SOLID');
  assets.set(hash, Uint8Array.from(Buffer.from(PNG.split(',')[1], 'base64')));
  g = graphFromScene(scene, { assets });
  assert.equal(g.getNode('i').fills[0].type, 'IMAGE');
  assert.deepEqual(sceneFromGraph(g), scene);
});

test('#RRGGBBAA fills carry their alpha in the paint opacity, not as an opaque colour', () => {
  const g = graphFromScene({ schemaVersion: 1, nodes: [{ id: 'a', type: 'RECT', name: 'a', x: 0, y: 0, w: 10, h: 10, parentId: null, props: { fill: '#FF000080' } }] });
  const f = g.getNode('a').fills[0];
  assert.equal(f.color.a, 1);
  assert.ok(Math.abs(f.opacity - 128 / 255) < 1e-9);
});

test('v2 props map onto native fields: rotation, radii, stroke align and dash, effects, shapes', () => {
  const props = { rotation: 30, radii: [1, 2, 3, 4], stroke: '#000000', strokeAlign: 'outside', dash: [4, 2], effects: [{ type: 'DROP_SHADOW', color: '#00000040', x: 1, y: 2, blur: 8 }, { type: 'bogus' }], pointCount: 6 };
  const scene = { schemaVersion: 2, nodes: [
    { id: 's', type: 'STAR', name: 's', x: 0, y: 0, w: 10, h: 10, parentId: null, props },
    { id: 'e', type: 'ELLIPSE', name: 'e', x: 0, y: 0, w: 10, h: 10, parentId: null, props: {} },
    { id: 'l', type: 'LINE', name: 'l', x: 0, y: 0, w: 10, h: 0, parentId: null, props: {} },
  ] };
  const g = graphFromScene(scene);
  const n = g.getNode('s');
  assert.equal(n.type, 'STAR');
  assert.equal(n.rotation, 30);
  assert.equal(n.independentCorners, true);
  assert.deepEqual([n.topLeftRadius, n.topRightRadius, n.bottomRightRadius, n.bottomLeftRadius], [1, 2, 3, 4]);
  assert.equal(n.strokes[0].align, 'OUTSIDE');
  assert.deepEqual(n.strokes[0].dashPattern, [4, 2]);
  assert.equal(n.effects.length, 1);
  assert.equal(n.effects[0].radius, 8);
  assert.equal(n.pointCount, 6);
  assert.equal(g.getNode('e').type, 'ELLIPSE');
  assert.equal(g.getNode('l').type, 'LINE');
  assert.deepEqual(sceneFromGraph(g).nodes[0].props, props, 'props round-trip verbatim');
});
