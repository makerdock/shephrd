import './test-isolate.ts';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import type { CanvasNode } from '@shephrd/shared';
import { assetFile, createCanvas, deleteCanvas, getCanvas, saveCanvas, validateScene } from '../canvases/store.ts';
import type { FigmaClient } from './client.ts';
import { FigmaError } from './client.ts';
import { MAX_RENDERS, importPage, linkFile, mergeLocalNodes } from './import.ts';
import { colorHex, mapPage, sceneId } from './map.ts';
import { getFigmaFile, listFigmaFiles, touchFigmaFile } from './store.ts';

const here = path.dirname(fileURLToPath(import.meta.url));
const fx = (n: string) => JSON.parse(fs.readFileSync(path.join(here, 'fixtures', n), 'utf8')) as Record<string, any>;
const KEY = 'AbCdEfGhIjKlMnOpQrStUv';
const png = (tag: string) => Buffer.concat([Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]), Buffer.from(tag)]);

function fake(over: Partial<Record<keyof FigmaClient, (...a: any[]) => unknown>> = {}) {
  const calls: string[] = [];
  const rec = (name: string, f: (...a: any[]) => unknown) => async (...a: any[]) => (calls.push(name), f(...a));
  const client = {
    fileMeta: rec('fileMeta', () => fx('meta.json')),
    file: rec('file', () => fx('file-depth1.json')),
    fileNodes: rec('fileNodes', () => fx('nodes-page1.json')),
    fileImages: rec('fileImages', () => fx('file-images.json')),
    renderImages: rec('renderImages', () => fx('render.json')),
    download: rec('download', async (url: string) => ({ bytes: png(url), contentType: 'image/png' })),
    ...Object.fromEntries(Object.entries(over).map(([k, f]) => [k, rec(k, f!)])),
  } as unknown as FigmaClient;
  return { client, calls };
}

test('colorHex: opacity folds into alpha, opaque stays 6 digits', () => {
  assert.equal(colorHex({ r: 1, g: 0, b: 0, a: 1 }), '#ff0000');
  assert.equal(colorHex({ r: 0, g: 0, b: 0, a: 1 }, 0.5), '#00000080');
  assert.equal(colorHex(null), null);
});

test('sceneId: instance ids are rewritten, long ones hashed, and both fit the store', () => {
  assert.equal(sceneId('I1:2;5:6'), 'I1:2_5:6');
  const long = sceneId(`I${'1:2;'.repeat(40)}`);
  assert.ok(long.length <= 64 && /^[\w.:-]+$/.test(long));
});

test('mapPage: types, relative positions, fills, text, images, vectors and fallbacks', () => {
  const page = fx('nodes-page1.json').nodes['0:1'].document;
  const m = mapPage(page, { images: new Map([['ref-photo', { hash: 'a'.repeat(64), ext: 'png' }]]) });
  const by = (fid: string) => m.nodes.find((n) => n.props.figmaId === fid)!;
  assert.equal(by('1:1').type, 'FRAME');
  assert.equal(by('1:1').parentId, null);
  assert.deepEqual([by('1:1').x, by('1:1').y], [100, 100]);
  assert.equal(by('1:2').parentId, by('1:1').id);
  assert.deepEqual([by('1:2').x, by('1:2').y], [20, 40]); // 120-100, 140-100
  assert.equal(by('1:2').props.fill, '#3366cc80');
  assert.equal(by('1:2').props.stroke, '#ff0000');
  assert.equal(by('1:2').props.radius, 12);
  assert.deepEqual((by('1:2').props.figmaLayout as any).padding, [16, 16, 16, 16]);
  assert.equal(by('1:3').type, 'TEXT');
  assert.equal(by('1:3').props.text, 'Weekly digest');
  assert.equal(by('1:3').props.align, 'center');
  assert.equal(by('1:3').props.lineHeight, 1.2);
  assert.equal(by('1:3').props.color, '#ffffff');
  assert.equal(by('1:4').type, 'RECT');
  assert.equal(by('1:4').props.radius, 20);
  assert.equal(by('1:5').type, 'IMAGE');
  assert.equal(by('1:5').props.assetHash, 'a'.repeat(64));
  assert.equal(by('1:6').props.visible, false);
  assert.equal(by('1:7').type, 'VECTOR');
  assert.equal(by('1:7').props.d, 'M0 0L20 10L0 20Z');
  // Leaves Figma has to draw:
  assert.deepEqual(m.rasterize.sort(), ['1:11', '1:8', '1:9']);
  assert.equal(by('1:8').type, 'IMAGE');
  // A gradient + image fill on a container: the first colour, plus an IMAGE child behind.
  assert.equal(by('1:10').props.approx, undefined);
  assert.equal(by('1:12').props.approx, true);
  assert.equal(by('1:12').props.fill, '#0000ff');
  assert.ok(m.nodes.some((n) => n.parentId === by('1:10').id && n.props.figmaType === 'IMAGE_FILL'));
  // Instance ids.
  assert.equal(by('I1:2;5:7').parentId, by('I1:2;5:6').id);
  assert.deepEqual(m.imageRefs.sort(), ['ref-bg', 'ref-photo']);
  assert.deepEqual(m.unknownTypes, ['HOLOGRAM']);
  assert.equal(m.approximated, 1);
  // Everything is a node the store accepts.
  validateScene({ schemaVersion: 1, nodes: m.nodes }, { nodes: 20000, sceneBytes: 20 * 1024 * 1024 });
});

test('mapPage: past the node budget the page is truncated, not refused', () => {
  const kids = Array.from({ length: 50 }, (_, i) => ({ id: `2:${i}`, name: 'r', type: 'RECTANGLE', absoluteBoundingBox: { x: i, y: 0, width: 1, height: 1 }, fills: [] }));
  const m = mapPage({ id: '0:1', type: 'CANVAS', children: kids }, { maxNodes: 10 });
  assert.equal(m.nodes.length, 10);
  assert.equal(m.truncated, true);
  assert.ok(m.warnings.some((w) => /more than 10 nodes/.test(w)));
});

test('canary: every recorded page maps with no unknown node type but the known fake one, and the store accepts the scene', () => {
  for (const f of fs.readdirSync(path.join(here, 'fixtures')).filter((n) => /^nodes-.*\.json$/.test(n))) {
    const nodes = fx(f).nodes as Record<string, { document: unknown }>;
    for (const { document } of Object.values(nodes)) {
      const m = mapPage(document);
      const unknown = m.unknownTypes.filter((t) => t !== 'HOLOGRAM');
      assert.deepEqual(unknown, [], `${f}: unknown Figma node type(s) ${unknown.join(', ')}: teach map.ts about them`);
      assert.ok(m.nodes.length > 0, `${f}: nothing mapped`);
      validateScene({ schemaVersion: 1, nodes: m.nodes }, { nodes: 20000, sceneBytes: 20 * 1024 * 1024 });
    }
  }
});

test('linkFile: two calls, the page list and components cached, Recent order', async () => {
  const { client, calls } = fake();
  const f = await linkFile({ client, now: () => 1000 }, 'ws-f2a', KEY);
  assert.deepEqual(calls.sort(), ['file', 'fileMeta']);
  assert.equal(f.name, 'Herdr Dashboard');
  assert.equal(f.owner, 'Utkarsh Bhimte');
  assert.deepEqual(f.pages.map((p) => p.name), ['Page 1', 'Earlier explorations']); // the SECTION is not a page
  assert.equal(f.pages[0]!.canvasId, null);
  assert.deepEqual(f.components, [{ id: '1:20', name: 'Button/Primary', description: 'The main button' }]);
  assert.equal(f.version, '2001');
  assert.equal(f.lastModified, Date.parse('2026-12-18T10:00:00Z'));
  await linkFile({ client, now: () => 2000 }, 'ws-f2a', 'ZyXwVuTsRqPoNmLkJiHgFe');
  assert.deepEqual(listFigmaFiles('ws-f2a').map((x) => x.key), ['ZyXwVuTsRqPoNmLkJiHgFe', KEY]);
  touchFigmaFile('ws-f2a', KEY, 3000);
  assert.equal(listFigmaFiles('ws-f2a')[0]!.key, KEY);
  assert.equal(getFigmaFile('ws-other', KEY), null); // another Workspace never sees it
});

test('importPage: creates a canvas with a Figma source, stores image fills and renders as assets, then re-imports as a new version keeping local nodes', async () => {
  const ws = 'ws-f2b';
  const { client, calls } = fake();
  await linkFile({ client, now: () => 1000 }, ws, KEY);
  calls.length = 0;
  const r = await importPage({ client, now: () => 5000 }, ws, KEY, '0:1');
  assert.deepEqual([...new Set(calls)].sort(), ['download', 'fileImages', 'fileNodes', 'renderImages']);
  assert.equal(r.canvas.name, 'Herdr Dashboard - Page 1');
  assert.deepEqual(r.canvas.source, { kind: 'figma', fileKey: KEY, pageId: '0:1', fileVersion: '2001' });
  assert.equal(r.canvas.version, 1);
  assert.equal(r.stats.images, 2);
  assert.equal(r.stats.rasterized, 2); // 1:9 had no render URL
  assert.deepEqual(r.stats.unknownTypes, ['HOLOGRAM']);
  assert.equal(r.file.pages[0]!.canvasId, r.canvas.id);
  assert.equal(r.file.pages[0]!.importedVersion, '2001');
  const c = getCanvas(ws, r.canvas.id)!;
  const photo = c.scene.nodes.find((n) => n.props.figmaId === '1:5')!;
  const hash = photo.props.assetHash as string;
  assert.equal(hash, createHash('sha256').update(png('https://s3-alpha.figma.com/img/photo')).digest('hex'));
  assert.ok(assetFile(ws, c.id, hash));
  assert.ok(c.scene.nodes.find((n) => n.props.figmaId === '1:8')!.props.assetHash);
  assert.equal(c.scene.nodes.find((n) => n.props.figmaId === '1:9')!.props.assetHash, undefined);
  assert.ok(r.warnings.some((w) => /gradient/.test(w)));

  // The user draws on top; a re-import keeps that, replaces the Figma nodes, and is a new version.
  const note: CanvasNode = { id: 'note-1', type: 'TEXT', name: 'note', x: 5, y: 5, w: 50, h: 20, parentId: null, props: { text: 'mine', local: true } };
  const saved = saveCanvas(ws, c.id, { baseVersion: 1, scene: { schemaVersion: 1, nodes: [...c.scene.nodes, note] } }, 'user');
  assert.equal(saved.version, 2);
  const again = await importPage({ client, now: () => 6000 }, ws, KEY, '0:1');
  assert.equal(again.canvas.id, c.id);
  assert.equal(again.canvas.version, 3);
  const c3 = getCanvas(ws, c.id)!;
  assert.ok(c3.scene.nodes.some((n) => n.id === 'note-1'));
  assert.equal(c3.scene.nodes.filter((n) => n.props.figmaId === '1:2').length, 1);
  deleteCanvas(ws, c.id);
});

test('importPage: an unlinked file or page is a 404 and calls nothing', async () => {
  const { client, calls } = fake();
  await assert.rejects(importPage({ client }, 'ws-f2c', KEY, '0:1'), (e: any) => e.status === 404);
  await linkFile({ client }, 'ws-f2c', KEY);
  calls.length = 0;
  await assert.rejects(importPage({ client }, 'ws-f2c', KEY, '9:9'), (e: any) => e.status === 404);
  assert.equal(calls.length, 0);
});

test('importPage: a rate limit stops the import and leaves no canvas behind', async () => {
  const ws = 'ws-f2d';
  const { client } = fake({ fileImages: () => Promise.reject(new FigmaError('rate-limited', 'slow down', 429, 60)) });
  await linkFile({ client }, ws, KEY);
  await assert.rejects(importPage({ client }, ws, KEY, '0:1'), (e: any) => e.code === 'rate-limited');
  assert.equal(getFigmaFile(ws, KEY)!.pages[0]!.canvasId, null);
});

test('importPage: renders past the budget become placeholders, and the result says so', async () => {
  const ws = 'ws-f2e';
  const many = fx('nodes-page1.json');
  const kids = Array.from({ length: MAX_RENDERS + 5 }, (_, i) => ({ id: `7:${i}`, name: 'v', type: 'VECTOR', absoluteBoundingBox: { x: i, y: 0, width: 1, height: 1 }, fills: [] }));
  many.nodes['0:1'].document.children = kids;
  const { client } = fake({ fileNodes: () => many, renderImages: (_k: string, ids: string[]) => ({ images: Object.fromEntries(ids.map((i) => [i, `https://s3-alpha.figma.com/r/${i}`])) }) });
  await linkFile({ client }, ws, KEY);
  const r = await importPage({ client }, ws, KEY, '0:1');
  assert.equal(r.stats.rasterized, MAX_RENDERS);
  assert.ok(r.warnings.some((w) => /render budget/.test(w)));
});

test('the Figma caps apply only to canvases with a Figma source', () => {
  const nodes = Array.from({ length: 5001 }, (_, i): CanvasNode => ({ id: `n${i}`, type: 'RECT', name: 'r', x: 0, y: 0, w: 1, h: 1, parentId: null, props: {} }));
  assert.throws(() => createCanvas('ws-f2f', { name: 'hand made', scene: { schemaVersion: 1, nodes } }), (e: any) => e.status === 413);
  const c = createCanvas('ws-f2f', { name: 'figma', scene: { schemaVersion: 1, nodes } }, 'user', Date.now(), { kind: 'figma', fileKey: KEY, pageId: '0:1', fileVersion: '1' });
  assert.equal(c.nodeCount, 5001);
  deleteCanvas('ws-f2f', c.id);
});

test('mergeLocalNodes: a local node with a Figma id is renamed and both are kept, children follow, orphans go to the top', () => {
  const n = (id: string, parentId: string | null, local = false): CanvasNode => ({ id, type: 'RECT', name: id, x: 0, y: 0, w: 1, h: 1, parentId, props: local ? { local: true } : { figma: true } });
  const figma = [n('a', null), n('b', 'a')];
  const existing = [n('a', null, true), n('kid', 'a', true), n('stray', 'gone', true), n('onfig', 'b', true), n('oldfig', null)];
  const { nodes, truncated } = mergeLocalNodes(figma, existing, 100);
  assert.equal(truncated, false);
  assert.deepEqual(nodes.map((x) => x.id), ['a', 'b', 'a-local', 'kid', 'stray', 'onfig']);
  assert.equal(nodes.find((x) => x.id === 'kid')!.parentId, 'a-local'); // its parent was the local one
  assert.equal(nodes.find((x) => x.id === 'stray')!.parentId, null);
  assert.equal(nodes.find((x) => x.id === 'onfig')!.parentId, 'b'); // a Figma parent stays
  assert.equal(new Set(nodes.map((x) => x.id)).size, nodes.length);
});

test('mergeLocalNodes: room is reserved for the user\'s nodes at the cap', () => {
  const rect = (id: string, local: boolean): CanvasNode => ({ id, type: 'RECT', name: id, x: 0, y: 0, w: 1, h: 1, parentId: null, props: local ? { local: true } : {} });
  const figma = Array.from({ length: 10 }, (_, i) => rect(`f${i}`, false));
  const existing = [rect('l1', true), rect('l2', true)];
  const { nodes, truncated } = mergeLocalNodes(figma, existing, 10);
  assert.equal(nodes.length, 10);
  assert.equal(truncated, true);
  assert.deepEqual(nodes.slice(-2).map((x) => x.id), ['l1', 'l2']);
  assert.equal(nodes[7]!.id, 'f7');
});

test('importPage: a re-import of a page at the cap plus local nodes still saves (the last Figma nodes make room)', async () => {
  const ws = 'ws-f2g';
  const big = fx('nodes-page1.json');
  const kids = Array.from({ length: 20000 }, (_, i) => ({ id: `3:${i}`, name: 'r', type: 'RECTANGLE', absoluteBoundingBox: { x: i, y: 0, width: 1, height: 1 }, fills: [] }));
  big.nodes['0:1'].document.children = kids;
  const { client } = fake({ fileNodes: () => big });
  await linkFile({ client }, ws, KEY);
  const first = await importPage({ client }, ws, KEY, '0:1');
  assert.equal(first.canvas.nodeCount, 20000);
  const c = getCanvas(ws, first.canvas.id)!;
  const mine: CanvasNode[] = [1, 2, 3].map((i) => ({ id: `3:${i}`, type: 'TEXT', name: 'mine', x: 0, y: 0, w: 1, h: 1, parentId: null, props: { local: true, text: 'x' } })); // ids collide with Figma ids too
  saveCanvas(ws, c.id, { baseVersion: 1, scene: { schemaVersion: 1, nodes: [...c.scene.nodes.filter((n) => !['3:1', '3:2', '3:3'].includes(n.id)).slice(0, 19997), ...mine] } });
  const again = await importPage({ client }, ws, KEY, '0:1');
  assert.equal(again.canvas.nodeCount, 20000);
  assert.equal(again.truncated, true);
  const c3 = getCanvas(ws, c.id)!;
  assert.equal(c3.scene.nodes.filter((n) => n.props.local === true).length, 3);
  assert.equal(new Set(c3.scene.nodes.map((n) => n.id)).size, 20000);
});
