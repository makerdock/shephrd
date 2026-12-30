import test from 'node:test';
import assert from 'node:assert/strict';
import { OpsClient, diffOps, MAX_RETRIES } from '../src/ops-client.js';
import { parseScene, serializeScene } from '../src/codec.js';
import { standinServer } from '../standin-ops.mjs';
import { applyCanvasOps, CANVAS_OPS_MAX } from '../../../../packages/shared/src/canvas-ops.ts';

const node = (id, over = {}) => ({ id, type: 'RECT', name: id, x: 0, y: 0, w: 10, h: 10, parentId: null, props: {}, ...over });
const ids = (list) => list.map((n) => `${n.id}<${n.parentId ?? ''}`).join(' ');

/** A page (a node list the test edits like the editor does: new arrays, unchanged nodes shared) against a stand-in server. */
function setup(nodes = [node('f', { type: 'FRAME', w: 200, h: 200 }), node('a', { parentId: 'f', props: { fill: '#fff' } }), node('b')], opts = {}) {
  const server = standinServer({ schemaVersion: 2, nodes }, 1);
  const page = { list: nodes, loads: 0 };
  const states = [];
  let disabled = 0;
  const client = new OpsClient({
    transport: { post: async (v, ops) => { if (server.latency) await new Promise((r) => setTimeout(r, server.latency)); return server.post(v, ops); }, fetch: async () => server.fetch() },
    version: 1, flushMs: 0, getCurrent: () => page.list,
    onScene: (n) => { page.list = n; page.loads++; },
    onState: (s) => states.push(s), onDisabled: () => { disabled++; }, ...opts,
  });
  const edit = async (fn) => { page.list = fn(page.list); client.edited(); await client.flush(); };
  return { server, page, client, states, edit, disabled: () => disabled };
}
const setX = (id, x) => (l) => l.map((n) => (n.id === id ? { ...n, x } : n));

test('diffOps: the ops replay to exactly the next list (add, remove, reparent, reorder, props)', () => {
  const prev = [node('f', { type: 'FRAME' }), node('a', { parentId: 'f', props: { fill: '#fff', keep: 1 } }), node('b', { parentId: 'f' }), node('c')];
  const cases = {
    update: prev.map((n) => (n.id === 'a' ? { ...n, x: 5, name: 'A', props: { fill: '#000', extra: { d: [1] } } } : n)),
    add: [...prev, node('d', { parentId: 'f' })],
    'add parent+child': [...prev, node('p', { type: 'FRAME' }), node('k', { parentId: 'p' })],
    'add child listed before parent': [...prev, node('k', { parentId: 'p' }), node('p', { type: 'FRAME' })],
    remove: prev.filter((n) => n.id !== 'b'),
    'remove subtree': prev.filter((n) => n.id !== 'f' && n.id !== 'a' && n.id !== 'b'),
    'remove parent, children survive': prev.filter((n) => n.id !== 'f').map((n) => (n.parentId === 'f' ? { ...n, parentId: null } : n)),
    reparent: prev.map((n) => (n.id === 'c' ? { ...n, parentId: 'f' } : n)),
    reorder: [prev[3], prev[0], prev[2], prev[1]],
    'reorder and edit': [prev[2], prev[1], prev[0], { ...prev[3], w: 99 }],
  };
  for (const [name, next] of Object.entries(cases)) {
    const ops = diffOps(prev, next);
    assert.deepEqual(applyCanvasOps({ schemaVersion: 2, nodes: prev }, ops).scene.nodes, next, name);
  }
  assert.deepEqual(diffOps(prev, prev.slice()), [], 'no change, no ops');
});

test('an edit goes out as ops against the held version and the returned inverse is the undo step', async () => {
  const t = setup();
  await t.edit(setX('a', 30));
  assert.deepEqual(t.server.calls, [{ baseVersion: 1, ops: [{ op: 'update', id: 'a', patch: { x: 30 } }] }]);
  assert.equal(t.server.version, 2);
  assert.equal(t.client.version, 2);
  assert.equal(t.client.canUndo, true);
  assert.equal(t.client.canRedo, false);
  assert.equal(t.states.at(-1).status, 'saved');
});

test('undo and redo apply the inverse ops, reload the page, and walk the stack', async () => {
  const t = setup();
  const original = t.page.list;
  await t.edit(setX('a', 30));
  await t.edit((l) => l.filter((n) => n.id !== 'b'));
  await t.edit((l) => [...l, node('z', { w: 77 })]);
  assert.equal(ids(t.page.list), 'f< a<f z<');

  assert.equal(await t.client.undo(), true);
  assert.equal(ids(t.page.list), 'f< a<f'); // z gone
  assert.equal(await t.client.undo(), true);
  assert.equal(ids(t.page.list), 'f< a<f b<'); // b back, in its place
  assert.equal(t.page.list.find((n) => n.id === 'a').x, 30);
  assert.equal(await t.client.undo(), true);
  assert.deepEqual(t.page.list, original);
  assert.deepEqual(t.server.scene.nodes, original);
  assert.equal(t.client.canUndo, false);
  assert.equal(await t.client.undo(), false, 'an empty stack does nothing and sends nothing');
  const sent = t.server.calls.length;

  assert.equal(await t.client.redo(), true);
  assert.equal(await t.client.redo(), true);
  assert.equal(await t.client.redo(), true);
  assert.equal(ids(t.page.list), 'f< a<f z<');
  assert.equal(t.page.list.find((n) => n.id === 'a').x, 30);
  assert.equal(t.server.calls.length, sent + 3);
  assert.equal(t.client.canRedo, false);
  assert.equal(await t.client.redo(), false);
});

test('a new edit after an undo clears redo', async () => {
  const t = setup();
  await t.edit(setX('a', 30));
  await t.client.undo();
  assert.equal(t.client.canRedo, true);
  await t.edit(setX('b', 5));
  assert.equal(t.client.canRedo, false);
});

test('undo sends a pending edit first, so it is the step that is undone', async () => {
  const t = setup([node('a'), node('b')], { flushMs: 10_000 });
  t.page.list = setX('a', 40)(t.page.list);
  t.client.edited();
  assert.equal(t.client.canUndo, true);
  await t.client.undo();
  assert.equal(t.server.calls.length, 2); // the edit, then its inverse
  assert.equal(t.page.list.find((n) => n.id === 'a').x, 0);
});

test('edits that follow each other are one batch and one undo step', async () => {
  const t = setup([node('a'), node('b')], { flushMs: 20 });
  for (const x of [1, 2, 3]) { t.page.list = setX('a', x)(t.page.list); t.client.edited(); }
  await new Promise((r) => setTimeout(r, 80));
  await t.client.chain;
  assert.equal(t.server.calls.length, 1);
  assert.equal(t.server.calls[0].ops[0].patch.x, 3);
  await t.client.undo();
  assert.equal(t.page.list.find((n) => n.id === 'a').x, 0);
});

test('409: refetches, retries the same ops on the new version, and shows the merged scene', async () => {
  const t = setup();
  t.server.foreign([{ op: 'add', node: node('theirs', { x: 7 }) }]); // the server moves to v2 behind the page's back
  await t.edit(setX('a', 30));
  assert.deepEqual(t.server.calls.map((c) => c.baseVersion), [1, 2]); // stale, then the retry
  assert.equal(t.server.version, 3);
  assert.equal(t.page.list.find((n) => n.id === 'a').x, 30);
  assert.ok(t.page.list.some((n) => n.id === 'theirs'), 'the page now shows their node too');
  assert.equal(t.client.version, 3);
  assert.equal(t.states.at(-1).status, 'saved');
  await t.client.undo(); // the step undoes only our edit
  assert.equal(t.page.list.find((n) => n.id === 'a').x, 0);
  assert.ok(t.page.list.some((n) => n.id === 'theirs'));
});

test('409 that never clears gives up after MAX_RETRIES, keeps the history, and says so', async () => {
  const t = setup();
  await t.edit(setX('a', 1));
  let n = 0;
  const post = t.server.post;
  t.server.post = (v, ops) => { t.server.foreign([{ op: 'update', id: 'b', patch: { x: ++n } }]); return post(v, ops); };
  await t.edit(setX('a', 2));
  assert.equal(n, MAX_RETRIES + 1);
  assert.equal(t.states.at(-1).status, 'failed');
  assert.match(t.states.at(-1).error, /keeps changing/);
  assert.equal(t.client.undoStack.length, 1, 'the failed edit added no step');
  t.server.post = post;
  await t.client.flush(); // retrying sends the edit that is still pending
  assert.equal(t.states.at(-1).status, 'saved');
  assert.equal(t.client.undoStack.length, 2);
});

test('a refused edit (400): the page goes back to the server scene and no step is recorded', async () => {
  const t = setup();
  await t.edit((l) => l.map((n) => (n.id === 'a' ? { ...n, w: 1e12 } : n))); // beyond the coordinate limit
  assert.equal(t.states.at(-1).status, 'rejected');
  assert.match(t.states.at(-1).error, /op 0/);
  assert.equal(t.page.list.find((n) => n.id === 'a').w, 10);
  assert.equal(t.client.canUndo, false);
  assert.equal(t.server.version, 1);
  await t.edit(setX('a', 3)); // the next edit still goes through
  assert.equal(t.states.at(-1).status, 'saved');
});

test('an undo that no longer fits (400) is dropped with a message; older steps still work', async () => {
  const t = setup();
  await t.edit(setX('b', 9));
  await t.edit((l) => [...l, node('z')]);
  t.server.foreign([{ op: 'remove', id: 'z' }]); // the inverse of the add is `remove z`: z is already gone
  assert.equal(await t.client.undo(), false);
  assert.equal(t.states.at(-1).status, 'rejected');
  assert.match(t.states.at(-1).error, /Could not undo/);
  assert.equal(t.client.undoStack.length, 1);
  assert.equal(await t.client.undo(), true);
  assert.equal(t.page.list.find((n) => n.id === 'b').x, 0);
});

test('network down: edits stay pending, a failed undo keeps its step, retry works', async () => {
  const t = setup();
  await t.edit(setX('a', 30));
  t.server.down = true;
  assert.equal(await t.client.undo(), false);
  assert.equal(t.states.at(-1).status, 'failed');
  assert.equal(t.client.canUndo, true, 'the step is still there');
  await t.edit(setX('b', 4));
  assert.equal(t.states.at(-1).status, 'failed');
  t.server.down = false;
  await t.client.flush();
  assert.equal(t.states.at(-1).status, 'saved');
  assert.equal(t.server.scene.nodes.find((n) => n.id === 'b').x, 4);
});

test('ops off on the server (404): the client switches itself off and tells the page', async () => {
  const t = setup();
  t.server.enabled = false;
  await t.edit(setX('a', 30));
  assert.equal(t.disabled(), 1);
  assert.equal(t.states.at(-1).status, 'disabled');
  t.client.edited();
  assert.equal(t.client.timer, null, 'nothing is scheduled any more');
  assert.equal(await t.client.undo(), false);
});

test('a batch over the server cap goes in chunks, and one undo restores all of it', async () => {
  const t = setup([node('a')]);
  const many = Array.from({ length: CANVAS_OPS_MAX + 100 }, (_, i) => node(`n${i}`));
  await t.edit((l) => [...l, ...many]);
  assert.equal(t.server.calls.length, 2);
  assert.equal(t.server.scene.nodes.length, 1 + many.length);
  assert.equal(await t.client.undo(), true);
  assert.equal(t.server.scene.nodes.length, 1);
  assert.equal(t.client.canRedo, true);
});

test('reset (a host load) drops history and takes the new version', async () => {
  const t = setup();
  await t.edit(setX('a', 30));
  t.client.reset(9);
  assert.equal(t.client.version, 9);
  assert.equal(t.client.canUndo, false);
  assert.equal(t.client.canRedo, false);
});

const y = (id) => (l) => l.find((n) => n.id === id).y;

test('an edit made while an undo is in flight is kept: re-applied on the result and sent next', async () => {
  const t = setup();
  await t.edit(setX('a', 30));
  t.server.latency = 40;
  const undoing = t.client.undo();
  await new Promise((r) => setTimeout(r, 10)); // the request is in the air
  t.page.list = t.page.list.map((n) => (n.id === 'b' ? { ...n, y: 9 } : n));
  t.client.edited();
  await undoing;
  await t.client.flush();
  assert.equal(t.page.list.find((n) => n.id === 'a').x, 0, 'the undo happened');
  assert.equal(y('b')(t.page.list), 9, 'the page still shows the edit');
  assert.equal(y('b')(t.server.scene.nodes), 9, 'and the server has it');
  assert.equal(t.states.at(-1).status, 'saved');
  assert.equal(t.client.canRedo, false, 'a new edit clears redo');
});

test('an edit made while a redo is in flight is kept too', async () => {
  const t = setup();
  await t.edit(setX('a', 30));
  await t.client.undo();
  t.server.latency = 40;
  const redoing = t.client.redo();
  await new Promise((r) => setTimeout(r, 10));
  t.page.list = t.page.list.map((n) => (n.id === 'b' ? { ...n, y: 9 } : n));
  t.client.edited();
  await redoing;
  await t.client.flush();
  assert.equal(t.server.scene.nodes.find((n) => n.id === 'a').x, 30);
  assert.equal(y('b')(t.server.scene.nodes), 9);
  assert.equal(y('b')(t.page.list), 9);
});

test('an edit made during a 409 retry is kept: the merged scene plus the new edit', async () => {
  const t = setup();
  t.server.foreign([{ op: 'add', node: node('theirs') }]);
  t.server.latency = 40;
  t.page.list = setX('a', 30)(t.page.list);
  t.client.edited();
  const sending = t.client.flush();
  await new Promise((r) => setTimeout(r, 10));
  t.page.list = t.page.list.map((n) => (n.id === 'b' ? { ...n, y: 9 } : n));
  t.client.edited();
  await sending;
  await t.client.flush();
  assert.ok(t.page.list.some((n) => n.id === 'theirs'));
  assert.equal(t.page.list.find((n) => n.id === 'a').x, 30);
  assert.equal(y('b')(t.page.list), 9);
  assert.equal(y('b')(t.server.scene.nodes), 9);
  assert.equal(t.server.scene.nodes.find((n) => n.id === 'a').x, 30);
  assert.equal(t.states.at(-1).status, 'saved');
});

test('an edit made during an undo that removes the node it edits cannot be kept: it says so, nothing vanishes silently', async () => {
  const t = setup();
  await t.edit((l) => [...l, node('z')]);
  t.server.latency = 40;
  const undoing = t.client.undo(); // removes z
  await new Promise((r) => setTimeout(r, 10));
  t.page.list = t.page.list.map((n) => (n.id === 'z' ? { ...n, x: 50 } : n));
  t.client.edited();
  await undoing;
  await t.client.flush();
  assert.equal(t.states.at(-1).status, 'rejected');
  assert.match(t.states.at(-1).error, /meanwhile/);
  assert.ok(!t.page.list.some((n) => n.id === 'z'));
  assert.deepEqual(t.page.list, t.server.scene.nodes);
});

test('400 midway through a chunked batch: the chunks that landed get an undo step that matches the server', async () => {
  const t = setup([node('a')]);
  const many = Array.from({ length: CANVAS_OPS_MAX * 2 + 100 }, (_, i) => node(`n${i}`));
  const post = t.server.post;
  let calls = 0;
  t.server.post = (v, ops) => (++calls === 2 ? { status: 400, body: { error: 'op 7: nope' } } : post(v, ops));
  await t.edit((l) => [...l, ...many]);
  assert.equal(t.server.scene.nodes.length, 1 + CANVAS_OPS_MAX, 'chunk 1 is on the server');
  assert.equal(t.states.at(-1).status, 'rejected');
  assert.equal(t.client.undoStack.length, 1, 'and it can be undone');
  assert.equal(t.page.list.length, 1 + CANVAS_OPS_MAX, 'the page shows what the server has');
  assert.equal(await t.client.undo(), true);
  assert.deepEqual(t.server.scene.nodes.map((n) => n.id), ['a']);
});

test('a network failure midway through chunks keeps the rest pending; retrying sends only the rest and both parts undo', async () => {
  const t = setup([node('a')]);
  const many = Array.from({ length: CANVAS_OPS_MAX + 100 }, (_, i) => node(`n${i}`));
  const post = t.server.post;
  let calls = 0;
  t.server.post = (v, ops) => { if (++calls === 2) throw new Error('boom'); return post(v, ops); };
  await t.edit((l) => [...l, ...many]);
  assert.equal(t.states.at(-1).status, 'failed');
  assert.equal(t.server.scene.nodes.length, 1 + CANVAS_OPS_MAX);
  assert.equal(t.client.undoStack.length, 1);
  await t.client.flush();
  assert.equal(t.states.at(-1).status, 'saved');
  assert.equal(t.server.scene.nodes.length, 1 + many.length);
  assert.equal(t.server.calls.at(-1).ops.length, 100, 'only the remainder was resent');
  assert.equal(await t.client.undo(), true);
  assert.equal(await t.client.undo(), true);
  assert.deepEqual(t.server.scene.nodes.map((n) => n.id), ['a']);
});

test('codec: a v2 scene keeps its pages, styles, variables and schemaVersion through a load and a save', () => {
  const v2 = { schemaVersion: 2, version: 4, nodes: [{ id: 'e', type: 'ELLIPSE', name: 'e', x: 1, y: 2, w: 3, h: 4, parentId: null, props: { pageId: 'p2', styleRefs: { fill: 's1' } } }],
    pages: [{ id: 'p1', name: 'One' }, { id: 'p2', name: 'Two' }], styles: [{ id: 's1', kind: 'FILL', name: 'Brand', value: [{ type: 'SOLID', color: '#1B7B80' }] }], variables: [{ id: 'v1', name: 'gap', type: 'NUMBER', value: 8 }], future: { x: 1 } };
  const p = parseScene(JSON.stringify(v2));
  assert.deepEqual(serializeScene(p.nodes, p.version, p), v2);
  assert.equal(serializeScene(p.nodes, 0, null).schemaVersion, 1, 'no meta: the v1 shape, as before');
  const v1 = { schemaVersion: 1, nodes: [] };
  const q = parseScene(v1);
  assert.deepEqual(serializeScene(q.nodes, 0, q), v1, 'a v1 scene stays exactly v1');
});

test('an edit made during the undo\'s own pre-flush is kept, not replaced by the server scene', async () => {
  const t = setup([node('a'), node('b'), node('c')], { flushMs: 10_000 });
  await t.edit(setX('a', 10));
  t.server.latency = 40;
  t.page.list = t.page.list.map((n) => (n.id === 'b' ? { ...n, y: 6 } : n)); // pending, not sent
  t.client.edited();
  const undoing = t.client.undo();
  await new Promise((r) => setTimeout(r, 10)); // the pre-flush request is in the air
  t.page.list = t.page.list.map((n) => (n.id === 'c' ? { ...n, y: 7 } : n));
  t.client.edited();
  await undoing;
  await t.client.flush();
  for (const list of [t.page.list, t.server.scene.nodes]) {
    assert.equal(y('b')(list), 0, 'the pre-flushed edit is the step the undo reverted');
    assert.equal(y('c')(list), 7, 'the edit made during the pre-flush');
  }
  assert.equal(t.states.at(-1).status, 'saved');
});

test('redo with an edit pending does not apply a stale redo step after it', async () => {
  const t = setup([node('a'), node('b')], { flushMs: 10_000 });
  await t.edit(setX('a', 30));
  await t.client.undo();
  assert.equal(t.client.canRedo, true);
  t.page.list = t.page.list.map((n) => (n.id === 'b' ? { ...n, y: 5 } : n)); // a new edit, not yet sent
  t.client.edited();
  assert.equal(await t.client.redo(), false, 'the new edit cleared redo');
  assert.equal(t.server.scene.nodes.find((n) => n.id === 'a').x, 0, 'the old redo step was not applied');
  assert.equal(y('b')(t.server.scene.nodes), 5);
  assert.equal(t.client.canRedo, false);
});

test('the note for an edit that was not kept is marked lost (the page keeps it until dismissed)', async () => {
  const t = setup();
  await t.edit((l) => [...l, node('z')]);
  t.server.latency = 30;
  const undoing = t.client.undo();
  await new Promise((r) => setTimeout(r, 5));
  t.page.list = t.page.list.map((n) => (n.id === 'z' ? { ...n, x: 50 } : n));
  t.client.edited();
  await undoing;
  assert.equal(t.states.at(-1).lost, true);
  await t.edit(setX('a', 3)); // the next normal state clears it
  assert.equal(t.states.at(-1).lost, false);
});

test('codec: node-level fields the page does not know are written back by a save', () => {
  const raw = { schemaVersion: 2, nodes: [{ id: 'a', type: 'RECT', name: 'a', x: 1, y: 2, w: 3, h: 4, parentId: null, props: {}, futureField: { k: [1] }, locked2: true }, { id: 'b', type: 'RECT', name: 'b', x: 0, y: 0, w: 1, h: 1, parentId: null, props: {} }] };
  const p = parseScene(raw);
  assert.deepEqual(serializeScene(p.nodes, 0, p), raw);
  assert.deepEqual(serializeScene(p.nodes.slice().reverse(), 0, p).nodes.find((n) => n.id === 'a').futureField, { k: [1] }, 'matched by id, not by position');
  assert.equal('futureField' in serializeScene(p.nodes, 0, null).nodes[0], false, 'no meta: as before');
});

test('409, then a network error on the retry, then success: the page still ends up on the server scene', async () => {
  const t = setup();
  t.server.foreign([{ op: 'update', id: 'b', patch: { w: 99 } }]); // the server is at v2
  const post = t.server.post;
  let calls = 0;
  t.server.post = (v, ops) => { if (++calls === 2) throw new Error('boom'); return post(v, ops); }; // call 1: 409, call 2 (the retry): network error
  t.page.list = setX('a', 5)(t.page.list);
  t.client.edited();
  await t.client.flush();
  assert.equal(t.states.at(-1).status, 'failed');
  await t.client.flush(); // succeeds on the new version
  assert.equal(t.states.at(-1).status, 'saved');
  assert.equal(t.page.list.find((n) => n.id === 'b').w, 99, 'their change is on the page');
  assert.equal(t.page.list.find((n) => n.id === 'a').x, 5, 'and so is mine');
  assert.deepEqual(t.page.list, t.server.scene.nodes);
  assert.equal(t.client.version, t.server.version);
});

test('the same, when the failed retry was an undo', async () => {
  const t = setup();
  await t.edit(setX('a', 30));
  t.server.foreign([{ op: 'update', id: 'b', patch: { w: 99 } }]);
  const post = t.server.post;
  let calls = 0;
  t.server.post = (v, ops) => { if (++calls === 2) throw new Error('boom'); return post(v, ops); };
  assert.equal(await t.client.undo(), false); // 409, then the network error
  assert.equal(t.client.canUndo, true);
  assert.equal(await t.client.undo(), true);
  assert.deepEqual(t.page.list, t.server.scene.nodes);
  assert.equal(t.page.list.find((n) => n.id === 'b').w, 99);
});

/** Seeded PRNG, so a failing run can be replayed. */
const rng = (seed) => () => { seed = (seed + 0x6d2b79f5) | 0; let x = Math.imul(seed ^ (seed >>> 15), 1 | seed); x = (x + Math.imul(x ^ (x >>> 7), 61 | x)) ^ x; return ((x ^ (x >>> 14)) >>> 0) / 4294967296; };

test('fuzz: random edits, undo, redo, foreign edits (409) and removals (400), 4% network faults: page and server converge', async () => {
  const RUNS = Number(process.env.FUZZ_RUNS || 200);
  for (let seed = 1; seed <= RUNS; seed++) {
    const r = rng(seed);
    const pick = (a) => a[Math.floor(r() * a.length)];
    const t = setup([node('a'), node('b'), node('c', { type: 'FRAME', w: 100, h: 100 }), node('d', { parentId: 'c' })], { flushMs: 0 });
    let faults = 0.04, serial = 0;
    const post = t.server.post, fetch = t.server.fetch;
    t.server.post = (v, ops) => { if (r() < faults) throw new Error('fault'); return post(v, ops); };
    t.server.fetch = () => { if (r() < faults) throw new Error('fault'); return fetch(); };
    const log = [];
    for (let step = 0; step < 30; step++) {
      const what = r();
      const ids = t.page.list.map((n) => n.id);
      const serverIds = t.server.scene.nodes.map((n) => n.id);
      if (what < 0.4 && ids.length) { const id = pick(ids); const v = Math.floor(r() * 100); log.push(`x ${id}=${v}`); t.page.list = setX(id, v)(t.page.list); t.client.edited(); }
      else if (what < 0.5) { const id = `n${++serial}`; log.push(`add ${id}`); t.page.list = [...t.page.list, node(id, { x: Math.floor(r() * 50) })]; t.client.edited(); }
      else if (what < 0.58 && ids.length > 1) { const id = pick(ids); log.push(`rm ${id}`); const gone = new Set([id, ...t.page.list.filter((n) => n.parentId === id).map((n) => n.id)]); t.page.list = t.page.list.filter((n) => !gone.has(n.id)); t.client.edited(); }
      else if (what < 0.7) await t.client.undo();
      else if (what < 0.78) await t.client.redo();
      else if (what < 0.88 && serverIds.length) { const id = pick(serverIds); log.push(`foreign y ${id}`); t.server.foreign([{ op: 'update', id, patch: { y: Math.floor(r() * 100) } }]); }
      else if (what < 0.92 && serverIds.length > 1) { const id = pick(serverIds); log.push(`foreign rm ${id}`); t.server.foreign([{ op: 'remove', id }]); }
      else await t.client.flush();
      if (r() < 0.2) await new Promise((res) => setTimeout(res, 0));
    }
    faults = 0; // the network comes back: everything pending is sent
    for (let i = 0; i < 4; i++) await t.client.flush();
    const probe = t.page.list[0]?.id;
    if (probe) { t.page.list = setX(probe, 777)(t.page.list); t.client.edited(); await t.client.flush(); }
    assert.deepEqual(t.page.list, t.server.scene.nodes, `seed ${seed} diverged after: ${log.join('; ')}`);
    assert.equal(t.client.version, t.server.version, `seed ${seed} version`);
  }
});
