import './test-isolate.ts';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import type { CanvasNode } from '@shephrd/shared';
import { deleteCanvas, getCanvas, saveCanvas } from '../canvases/store.ts';
import { FigmaError, type FigmaClient } from './client.ts';
import { importPage, linkFile } from './import.ts';
import { getFigmaFile } from './store.ts';
import { updateFile } from './update.ts';

const here = path.dirname(fileURLToPath(import.meta.url));
const fx = (n: string) => JSON.parse(fs.readFileSync(path.join(here, 'fixtures', n), 'utf8')) as Record<string, any>;
const KEY = 'AbCdEfGhIjKlMnOpQrStUv';
const png = Buffer.concat([Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]), Buffer.from('u')]);

/** A Figma at `state.version` with the given pages; every call is recorded. */
function world() {
  const state = { version: '2001', pages: [{ id: '0:1', name: 'Page 1', type: 'CANVAS' }, { id: '0:2', name: 'Earlier explorations', type: 'CANVAS' }] as Record<string, unknown>[], text: 'Weekly digest', failNodes: new Set<string>(), delay: 0 };
  const calls: string[] = [];
  const client = {
    fileMeta: async () => (calls.push('fileMeta'), { file: { ...fx('meta.json').file, version: state.version } }),
    file: async () => (calls.push('file'), { ...fx('file-depth1.json'), version: state.version, document: { id: '0:0', type: 'DOCUMENT', children: state.pages } }),
    fileNodes: async (_k: string, ids: string[]) => {
      calls.push(`nodes:${ids[0]}`);
      if (state.delay) await new Promise((r) => setTimeout(r, state.delay));
      if (state.failNodes.has(ids[0]!)) throw new FigmaError('rate-limited', 'Figma rate limit', 429, 120);
      const d = fx('nodes-page1.json');
      const page = d.nodes['0:1'].document;
      page.id = ids[0];
      page.children[0].children[0].children[0].characters = state.text;
      return { nodes: { [ids[0]!]: { document: page } } };
    },
    fileImages: async () => (calls.push('fileImages'), fx('file-images.json')),
    renderImages: async () => (calls.push('renderImages'), fx('render.json')),
    download: async () => (calls.push('download'), { bytes: png, contentType: 'image/png' }),
  } as unknown as FigmaClient;
  return { state, calls, deps: { client, now: () => 9000 } };
}

async function linked(ws: string, w = world()) {
  await linkFile(w.deps, ws, KEY);
  const a = await importPage(w.deps, ws, KEY, '0:1');
  w.calls.length = 0;
  return { w, canvasId: a.canvas.id };
}

test('update: the same version with every page at it is one call', async () => {
  const { w } = await linked('ws-u1');
  const r = await updateFile(w.deps, 'ws-u1', KEY);
  assert.equal(r.status, 'up-to-date');
  assert.deepEqual(w.calls, ['fileMeta']);
  assert.deepEqual(r.pages.map((p) => p.result), ['unchanged']);
});

test('update: a new version whose page JSON is the same re-downloads nothing and saves no canvas version', async () => {
  const { w, canvasId } = await linked('ws-u2');
  w.state.version = '2002';
  const r = await updateFile(w.deps, 'ws-u2', KEY);
  assert.equal(r.status, 'updated');
  assert.deepEqual(r.pages.map((p) => p.result), ['unchanged', 'new']);
  assert.deepEqual([...new Set(w.calls)].sort(), ['file', 'fileMeta', 'nodes:0:1']);
  assert.equal(getCanvas('ws-u2', canvasId)!.version, 1);
  assert.equal(getFigmaFile('ws-u2', KEY)!.pages[0]!.importedVersion, '2002');
  // …so the next check is cheap again.
  w.calls.length = 0;
  assert.equal((await updateFile(w.deps, 'ws-u2', KEY)).status, 'up-to-date');
  assert.deepEqual(w.calls, ['fileMeta']);
});

test('update: a changed page becomes a new canvas version and the user\'s nodes stay', async () => {
  const { w, canvasId } = await linked('ws-u3');
  const c = getCanvas('ws-u3', canvasId)!;
  const note: CanvasNode = { id: 'note-1', type: 'TEXT', name: 'note', x: 1, y: 1, w: 9, h: 9, parentId: null, props: { text: 'mine', local: true } };
  saveCanvas('ws-u3', canvasId, { baseVersion: c.version, scene: { schemaVersion: 1, nodes: [...c.scene.nodes, note] } });
  w.state.version = '2002';
  w.state.text = 'Monthly digest';
  const r = await updateFile(w.deps, 'ws-u3', KEY);
  assert.equal(r.pages[0]!.result, 'updated');
  const after = getCanvas('ws-u3', canvasId)!;
  assert.equal(after.version, 3);
  assert.equal(after.source?.fileVersion, '2002');
  assert.equal(after.scene.nodes.find((n) => n.props.figmaId === '1:3')!.props.text, 'Monthly digest');
  assert.ok(after.scene.nodes.some((n) => n.id === 'note-1'));
});

test('update: a page Figma dropped is marked removed and keeps its canvas; a new page is listed, not fetched', async () => {
  const { w, canvasId } = await linked('ws-u4');
  w.state.version = '2002';
  w.state.pages = [{ id: '0:9', name: 'Fresh', type: 'CANVAS' }];
  const r = await updateFile(w.deps, 'ws-u4', KEY);
  assert.deepEqual(r.pages.map((p) => [p.id, p.result]), [['0:9', 'new'], ['0:1', 'removed']]);
  assert.ok(getCanvas('ws-u4', canvasId));
  assert.equal(r.file.pages.find((p) => p.id === '0:1')!.removed, true);
  assert.ok(!w.calls.includes('nodes:0:9'));
});

test('update: a rate limit stops the walk, finished pages keep their result, the rest wait, and the next update finishes', async () => {
  const w = world();
  await linkFile(w.deps, 'ws-u5', KEY);
  await importPage(w.deps, 'ws-u5', KEY, '0:1');
  await importPage(w.deps, 'ws-u5', KEY, '0:2');
  w.state.version = '2002';
  w.state.text = 'Changed';
  w.state.failNodes.add('0:2');
  w.calls.length = 0;
  const r = await updateFile(w.deps, 'ws-u5', KEY);
  assert.equal(r.status, 'limited');
  assert.equal(r.retryAfterSec, 120);
  assert.deepEqual(r.pages.map((p) => p.result), ['updated', 'skipped']);
  w.state.failNodes.clear();
  const again = await updateFile(w.deps, 'ws-u5', KEY);
  assert.equal(again.status, 'updated');
  assert.deepEqual(again.pages.map((p) => p.result), ['unchanged', 'updated']); // page 1 was already current
  assert.equal((await updateFile(w.deps, 'ws-u5', KEY)).status, 'up-to-date');
});

test('update: an unlinked file is a 404, and two updates at once are a 409', async () => {
  const w = world();
  await assert.rejects(updateFile(w.deps, 'ws-u6', KEY), (e: any) => e.status === 404);
  await linkFile(w.deps, 'ws-u6', KEY);
  await importPage(w.deps, 'ws-u6', KEY, '0:1');
  w.state.version = '2002';
  w.state.text = 'x';
  w.state.delay = 30;
  const [a, b] = await Promise.allSettled([updateFile(w.deps, 'ws-u6', KEY), updateFile(w.deps, 'ws-u6', KEY)]);
  assert.equal(a.status, 'fulfilled');
  assert.equal(b.status, 'rejected');
  assert.equal((b as PromiseRejectedResult).reason.status, 409);
  deleteCanvas('ws-u6', getFigmaFile('ws-u6', KEY)!.pages[0]!.canvasId!);
});
