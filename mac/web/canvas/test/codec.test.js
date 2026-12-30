import test from 'node:test';
import assert from 'node:assert/strict';
import { parseScene, serializeScene, SceneError } from '../src/codec.js';

const node = (id, type, x, y, w, h, parentId = null, props = {}) => ({ id, type, name: id, x, y, w, h, parentId, props });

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
    '{', '[]', { schemaVersion: 3, nodes: [] }, { schemaVersion: 0, nodes: [] }, { schemaVersion: 1 },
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
  assert.equal(nodes.length, 4);
});

test('codec: reads schemaVersion 2 (the flagged server format) and still writes 1', () => {
  const { nodes, version } = parseScene({ schemaVersion: 2, version: 3, nodes: [{ id: 'e', type: 'ELLIPSE', x: 1, y: 2, w: 3, h: 4 }], pages: [] });
  assert.equal(nodes[0].type, 'ELLIPSE');
  assert.equal(serializeScene(nodes, version).schemaVersion, 1);
});
