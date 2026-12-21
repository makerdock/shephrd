import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import type { Canvas, CanvasNode } from '@shephrd/shared';
import { exportSheetHtml, sheetFileName } from './sheet-export.ts';

/** The Sheet HTML export: the five node kinds, read-only Figma nodes, annotations, an empty canvas, hostile text. */
const node = (id: string, over: Partial<CanvasNode> = {}): CanvasNode => ({ id, type: 'RECT', name: id, x: 0, y: 0, w: 10, h: 10, parentId: null, props: {}, ...over });
const canvas = (nodes: CanvasNode[], name = 'Home'): Canvas => ({ id: 'cnv-000000000001', workspaceId: 'w', name, version: 3, nodeCount: nodes.length, bytes: 0, createdAt: 0, updatedAt: 0, scene: { schemaVersion: 1, nodes } });
const PNG = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR4nGP4z8DwHwAFAAH/q842iQAAAABJRU5ErkJggg==', 'base64');

describe('exportSheetHtml', () => {
  it('an empty canvas is a valid, empty document', () => {
    const e = exportSheetHtml(canvas([]));
    assert.match(e.html, /^<!doctype html>/);
    assert.doesNotMatch(e.html, /data-name/);
    assert.equal(e.version, 3);
    assert.equal(e.fileName, 'Home.html');
    assert.equal(e.bytes, Buffer.byteLength(e.html));
    assert.deepEqual(Object.values(e.stats).reduce((a, b) => a + b, 0), 0);
  });

  it('frames nest, with parent-relative absolute positions; the top level is relative', () => {
    const e = exportSheetHtml(canvas([node('f', { type: 'FRAME', name: 'Hero', w: 400, h: 300, props: { fill: '#112233', cornerRadius: 8 } }), node('r', { parentId: 'f', x: 20, y: 30, w: 50, h: 40, props: { fill: 'red', stroke: '#000', strokeWidth: 2 } })]));
    assert.match(e.html, /<div data-name="Hero" style="position:relative;width:400px;height:300px;[^"]*background:#112233[^"]*border-radius:8px[^"]*">/);
    assert.match(e.html, /<div data-name="r" style="position:absolute;left:20px;top:30px;width:50px;height:40px;[^"]*background:red;border:2px solid #000">/);
    assert.ok(e.html.indexOf('data-name="r"') > e.html.indexOf('data-name="Hero"'));
    assert.ok(e.html.indexOf('data-name="r"') < e.html.indexOf('</div>'), 'the child is inside the frame');
    assert.equal(e.stats.frames, 1);
    assert.equal(e.stats.rects, 1);
  });

  it('a child listed before its parent still lands inside it', () => {
    const e = exportSheetHtml(canvas([node('c', { parentId: 'g' }), node('g', { type: 'GROUP' })]));
    assert.ok(e.html.indexOf('data-name="g"') < e.html.indexOf('data-name="c"'));
    assert.equal(e.stats.groups, 1);
  });

  it('text is escaped, keeps its style and cannot inject markup', () => {
    const e = exportSheetHtml(canvas([node('t', { type: 'TEXT', name: 'x" onload="1', props: { text: '<script>alert(1)</script> & "q"\nline2', fontSize: 20, fontWeight: 700, align: 'center', fill: '#ff0000' } })]));
    assert.match(e.html, /&lt;script&gt;alert\(1\)&lt;\/script&gt; &amp; &quot;q&quot;\nline2/);
    assert.doesNotMatch(e.html, /<script/);
    assert.match(e.html, /data-name="x&quot; onload=&quot;1"/);
    assert.match(e.html, /font-size:20px;font-weight:700;color:#ff0000;text-align:center;white-space:pre-wrap/);
    assert.equal(e.stats.text, 1);
  });

  it('a hostile colour never reaches a style', () => {
    const e = exportSheetHtml(canvas([node('r', { props: { fill: 'red;background:url(//evil)', stroke: '"><script>' } })]));
    assert.doesNotMatch(e.html, /evil|<script/);
    assert.ok(e.warnings.some((w) => /fill/.test(w)));
  });

  it('images become data: URIs; a missing or oversized asset is a placeholder', () => {
    const asset = (h: string) => (h === 'ok' ? { bytes: PNG, ext: 'png' } : null);
    const e = exportSheetHtml(canvas([node('i', { type: 'IMAGE', props: { assetHash: 'ok' } }), node('j', { type: 'IMAGE', props: { assetHash: 'gone' } }), node('k', { type: 'IMAGE', props: { assetHash: 'ok' } })]), { asset, maxImageBytes: PNG.length });
    assert.match(e.html, /<img data-name="i" style="[^"]*" src="data:image\/png;base64,iVBOR/);
    assert.equal(e.stats.images, 3);
    assert.equal(e.stats.missingImages, 2, 'one absent, one over the byte budget');
    assert.ok(e.warnings.some((w) => /2 images not available/.test(w)));
  });

  it('vectors are an inline svg path; bad path data is a dashed box', () => {
    const e = exportSheetHtml(canvas([node('v', { type: 'VECTOR', w: 20, h: 20, props: { d: 'M0 0L20 20', stroke: '#00f' } }), node('bad', { type: 'VECTOR', props: { d: 'M0 0"><script>' } })]));
    assert.match(e.html, /<svg data-name="v"[^>]*viewBox="0 0 20 20"><path d="M0 0L20 20" fill="none" stroke="#00f" stroke-width="1"\/><\/svg>/);
    assert.doesNotMatch(e.html, /<script/);
    assert.equal(e.stats.vectors, 2);
  });

  it('read-only Figma nodes are marked and counted apart from editable ones', () => {
    const e = exportSheetHtml(canvas([node('a', { type: 'FRAME', props: { figma: true, figmaId: 'I12:3;45:6', figmaType: 'INSTANCE' } }), node('b', { type: 'FRAME', name: 'Mine' })]));
    assert.match(e.html, /<div data-name="a" data-shephrd-readonly="true" data-figma-id="I12:3;45:6" data-figma-type="INSTANCE"/);
    const mine = /<div data-name="Mine"[^>]*>/.exec(e.html)![0];
    assert.doesNotMatch(mine, /readonly|figma/);
    assert.equal(e.stats.readOnly, 1);
    assert.ok(e.warnings.some((w) => /1 Figma node are copies/.test(w)));
  });

  it('annotations stay as marked layers and are not counted as read-only', () => {
    const e = exportSheetHtml(canvas([node('f', { type: 'FRAME', props: { figma: true } }), node('n', { type: 'TEXT', parentId: 'f', props: { local: true, text: 'check spacing' } })]));
    assert.match(e.html, /data-name="Annotation: check spacing" data-shephrd-annotation="true"/);
    assert.equal(e.stats.annotations, 1);
    assert.equal(e.stats.readOnly, 1);
    assert.doesNotMatch(/<div data-name="Annotation[^>]*>/.exec(e.html)![0], /readonly/);
  });

  it('stops at the node cap and says so', () => {
    const e = exportSheetHtml(canvas([node('a'), node('b'), node('c')]), { maxNodes: 2 });
    assert.equal(e.html.match(/data-name=/g)!.length, 2);
    assert.ok(e.warnings.some((w) => /first 2 nodes/.test(w)));
  });

  it('file names are safe', () => {
    assert.equal(sheetFileName('../../etc/passwd'), 'etcpasswd.html');
    assert.equal(sheetFileName('///'), 'canvas.html');
    assert.equal(sheetFileName('Landing 🎨 ホーム'), 'Landing ホーム.html');
  });
});
