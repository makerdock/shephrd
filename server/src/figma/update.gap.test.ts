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

test('gap: a rate limit on the page-list refresh (2nd call) is a thrown 429 with retryAfterSec, nothing imported, and the next update works', async () => {
  const { w } = await linked('ws-g1');
  w.state.version = '3001';
  const orig = (w.deps.client as any).file;
  let limited = true;
  (w.deps.client as any).file = async (...a: unknown[]) => { if (limited) throw new FigmaError('rate-limited', 'limited', 429, 90); return orig(...a); };
  await assert.rejects(updateFile(w.deps, 'ws-g1', KEY), (e: any) => e.code === 'rate-limited' && e.retryAfterSec === 90);
  assert.ok(!w.calls.some((c) => c.startsWith('nodes')));
  limited = false;
  const r = await updateFile(w.deps, 'ws-g1', KEY); // the lock was released
  assert.ok(['updated', 'limited'].includes(r.status));
  assert.equal(r.pages.find((p) => p.id === '0:1')?.result, 'unchanged');
});

test('gap: a rate limit on the very first meta call is a thrown 429 and releases the lock', async () => {
  const { w } = await linked('ws-g2');
  const orig = (w.deps.client as any).fileMeta;
  (w.deps.client as any).fileMeta = async () => { throw new FigmaError('rate-limited', 'limited', 429, 30); };
  await assert.rejects(updateFile(w.deps, 'ws-g2', KEY), (e: any) => e.retryAfterSec === 30);
  (w.deps.client as any).fileMeta = orig;
  assert.equal((await updateFile(w.deps, 'ws-g2', KEY)).status, 'up-to-date');
});

test('gap: an invalid token mid-update is thrown and releases the lock', async () => {
  const { w } = await linked('ws-g3');
  w.state.version = '3002';
  (w.deps.client as any).fileNodes = async () => { throw new FigmaError('invalid-token', 'nope', 401); };
  await assert.rejects(updateFile(w.deps, 'ws-g3', KEY), (e: any) => e.code === 'invalid-token');
  await assert.rejects(updateFile(w.deps, 'ws-g3', KEY), (e: any) => e.code === 'invalid-token'); // not a 409 "already running"
});
