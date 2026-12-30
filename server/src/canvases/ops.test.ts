import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import fs from 'node:fs';
import http from 'node:http';
import type { AddressInfo } from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { after, before, describe, it } from 'node:test';
import express from 'express';
import { CanvasOpError, applyCanvasOps, type Canvas, type CanvasNode, type CanvasOp, type CanvasScene } from '@shephrd/shared';

/**
 * Canvas edit ops (Figma-like D2). The pure `applyCanvasOps` (apply, inverse/undo, atomic batches, cycles), then the store and route
 * with `SHEPHRD_CANVAS_SCHEMA_V2=1` (v1 scene read → ops → saved v2). The flag-off 404 is pinned in canvases.test.ts.
 */
const tmp = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'shephrd-canvas-ops-')));
process.env.SHEPHRD_DATA_DIR = path.join(tmp, 'data');
process.env.SHEPHRD_CANVAS_SCHEMA_V2 = '1';
const store = await import('./store.ts');
const { canvasRouter } = await import('./routes.ts');
after(() => fs.rmSync(tmp, { recursive: true, force: true }));

const node = (id: string, over: Partial<CanvasNode> = {}): CanvasNode => ({ id, type: 'RECT', name: id, x: 0, y: 0, w: 10, h: 10, parentId: null, props: {}, ...over });
const scene2 = (...nodes: CanvasNode[]): CanvasScene => ({ schemaVersion: 2, nodes });
const ids = (s: CanvasScene) => s.nodes.map((n) => `${n.id}<${n.parentId ?? ''}`).join(' ');
const failsAt = (fn: () => unknown, i: number) => assert.throws(fn, (e) => e instanceof CanvasOpError && e.opIndex === i);

describe('applyCanvasOps', () => {
  const base = scene2(node('f', { type: 'FRAME' }), node('a', { parentId: 'f', props: { fill: '#fff', keep: 1 } }), node('b', { parentId: 'f' }), node('c'));

  it('adds, updates, moves and removes; the inverse undoes the whole batch', () => {
    const ops: CanvasOp[] = [
      { op: 'add', node: node('d', { parentId: 'f' }), index: 1 },
      { op: 'update', id: 'a', patch: { x: 5, name: 'A', props: { fill: '#000', stroke: '#111' }, unsetProps: ['keep'] } },
      { op: 'move', id: 'c', parentId: 'f', index: 0 },
      { op: 'remove', id: 'b' },
    ];
    const out = applyCanvasOps(base, ops);
    assert.equal(ids(out.scene), 'c<f f< d<f a<f');
    const a = out.scene.nodes.find((n) => n.id === 'a')!;
    assert.deepEqual([a.x, a.name, a.props], [5, 'A', { fill: '#000', stroke: '#111' }]);
    assert.deepEqual(applyCanvasOps(out.scene, out.inverse).scene, base);
    // Redo = the inverse of the inverse.
    assert.deepEqual(applyCanvasOps(applyCanvasOps(out.scene, out.inverse).scene, ops).scene, out.scene);
  });

  it('removing a subtree restores it in place, even when a child is listed before its parent', () => {
    const s = scene2(node('x'), node('kid', { parentId: 'p' }), node('y'), node('p', { type: 'FRAME' }), node('z'));
    const out = applyCanvasOps(s, [{ op: 'remove', id: 'p' }]);
    assert.equal(ids(out.scene), 'x< y< z<');
    assert.deepEqual(applyCanvasOps(out.scene, out.inverse).scene, s);
  });

  it('never mutates its input', () => {
    const frozen = structuredClone(base);
    applyCanvasOps(base, [{ op: 'update', id: 'a', patch: { x: 1, props: { fill: '#f00' } } }, { op: 'remove', id: 'f' }]);
    assert.deepEqual(base, frozen);
  });

  it('is atomic and names the bad op', () => {
    const frozen = structuredClone(base);
    failsAt(() => applyCanvasOps(base, [{ op: 'update', id: 'a', patch: { x: 1 } }, { op: 'remove', id: 'nope' }]), 1);
    assert.deepEqual(base, frozen);
  });

  it('refuses cycles, duplicates, unknown parents, bad numbers, bad indexes and unknown ops', () => {
    failsAt(() => applyCanvasOps(base, [{ op: 'move', id: 'f', parentId: 'a' }]), 0);
    failsAt(() => applyCanvasOps(base, [{ op: 'move', id: 'f', parentId: 'f' }]), 0);
    failsAt(() => applyCanvasOps(base, [{ op: 'add', node: node('a') }]), 0);
    failsAt(() => applyCanvasOps(base, [{ op: 'add', node: node('q', { parentId: 'ghost' }) }]), 0);
    failsAt(() => applyCanvasOps(base, [{ op: 'add', node: node('bad id') }]), 0);
    failsAt(() => applyCanvasOps(base, [{ op: 'update', id: 'a', patch: { w: Number.NaN } }]), 0);
    failsAt(() => applyCanvasOps(base, [{ op: 'update', id: 'a', patch: { x: 1e9 } }]), 0);
    failsAt(() => applyCanvasOps(base, [{ op: 'move', id: 'a', parentId: null, index: 99 }]), 0);
    failsAt(() => applyCanvasOps(base, [{ op: 'explode' } as never]), 0);
  });
});

describe('ops over the store and route (flag on)', () => {
  const ws = { id: 'w1', root: path.join(tmp, 'root'), orchestrators: [{ id: 'w1:t1', name: 'Workspace agent', level: 'workspace', agents: [{ paneId: 'w1:p1' }], spawned: [], session: null }] };
  const fleet = Object.assign(new EventEmitter(), { state: { workspaces: [ws] }, orchestratorOf: () => ws.orchestrators[0], workspaceOf: () => ws });
  let server: http.Server;
  let port = 0;
  before(async () => {
    const app = express();
    app.use('/api', canvasRouter(fleet as never));
    server = http.createServer(app);
    await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
    port = (server.address() as AddressInfo).port;
  });
  after(() => server.close());
  const post = (p: string, json: unknown) =>
    new Promise<{ status: number; body: any }>((resolve, reject) => {
      const data = Buffer.from(JSON.stringify(json));
      const req = http.request({ host: '127.0.0.1', port, method: 'POST', path: `/api/workspaces/w1/canvases${p}`, headers: { 'content-type': 'application/json', 'content-length': data.length } }, (res) => {
        const chunks: Buffer[] = [];
        res.on('data', (c) => chunks.push(c));
        res.on('end', () => resolve({ status: res.statusCode ?? 0, body: JSON.parse(Buffer.concat(chunks).toString() || 'null') }));
      });
      req.on('error', reject);
      req.end(data);
    });

  it('a v1 canvas takes ops, is saved as v2, and the inverse restores it; stale base is 409; a bad op saves nothing', async () => {
    // Created with a v1 scene body: migrated on write because the flag is on.
    const c = (await post('', { name: 'Ops', scene: { schemaVersion: 1, nodes: [node('a'), node('b')] } })).body as Canvas;
    assert.equal(c.scene.schemaVersion, 2);
    const ok = await post(`/${c.id}/ops`, { baseVersion: 1, ops: [{ op: 'update', id: 'a', patch: { x: 40 } }, { op: 'remove', id: 'b' }] });
    assert.equal(ok.status, 200, JSON.stringify(ok.body));
    assert.equal(ok.body.canvas.version, 2);
    assert.deepEqual(ok.body.canvas.scene.nodes.map((n: CanvasNode) => [n.id, n.x]), [['a', 40]]);

    const stale = await post(`/${c.id}/ops`, { baseVersion: 1, ops: [{ op: 'remove', id: 'a' }] });
    assert.equal(stale.status, 409);
    assert.equal(stale.body.currentVersion, 2);

    const bad = await post(`/${c.id}/ops`, { baseVersion: 2, ops: [{ op: 'remove', id: 'ghost' }] });
    assert.equal(bad.status, 400);
    assert.equal(store.getSummary('w1', c.id)!.version, 2);
    assert.equal((await post(`/${c.id}/ops`, { baseVersion: 2, ops: [] })).status, 400);

    const undo = await post(`/${c.id}/ops`, { baseVersion: 2, ops: ok.body.inverse });
    assert.equal(undo.status, 200);
    assert.deepEqual(undo.body.canvas.scene, c.scene);
    assert.equal((await post(`/cnv-000000000000/ops`, { baseVersion: 1, ops: [{ op: 'remove', id: 'a' }] })).status, 404);
  });
});
