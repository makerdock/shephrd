// End-to-end check of every tool in a real browser (system Chromium via playwright-core), against the dev harness.
// Usage: node e2e/run.mjs   (INSTABOX_HEADLESS=1 keeps it off the desktop). Writes screenshots/*.png.
import { chromium } from 'playwright-core';
import assert from 'node:assert/strict';
import { mkdirSync } from 'node:fs';
import { build } from '../build.mjs';
import { serve } from '../serve.mjs';

// Builds the production bundle into a scratch folder (plus the stand-in host) and serves it with the Mac host's headers
// (CSP, application/wasm, immutable caching), so what is tested is what ships.
mkdirSync('screenshots', { recursive: true });
const OUT = process.env.E2E_OUT || 'e2e/out';
await build({ out: OUT, quiet: true });
const served = [];
const server = await serve(OUT, { inject: '<script src="dev-host.js"></script>', onRequest: (p, status) => served.push({ p, status }) });
const { copyFileSync } = await import('node:fs');
copyFileSync('dev-host.js', `${OUT}/dev-host.js`);
const URL0 = `http://localhost:${server.port}/`;
const stop = () => server.close();

const browser = await chromium.launch({ executablePath: process.env.CHROMIUM || '/usr/bin/chromium', headless: true, args: ['--no-sandbox', '--use-gl=angle', '--use-angle=swiftshader', '--enable-unsafe-swiftshader'] });
const page = await browser.newPage({ viewport: { width: 1280, height: 800 }, deviceScaleFactor: Number(process.env.E2E_DSF || 1) });
const problems = [], requests = [];
page.on('console', (m) => { if (['error', 'warning'].includes(m.type())) problems.push(m.text()); });
page.on('pageerror', (e) => problems.push(String(e)));
page.on('request', (r) => requests.push(r.url()));

const shot = (name) => page.screenshot({ path: `screenshots/${name}.png` });
const scene = () => page.evaluate(() => window.shephrdCanvas.getScene());
const nodes = async () => (await scene()).nodes;
const log = () => page.evaluate(() => window.__canvasLog);
const view = () => page.evaluate(() => ({ ...window.shephrdCanvas._editor.view }));
const sel = () => page.evaluate(() => [...window.shephrdCanvas._editor.selection]);
const wait = (ms) => page.waitForTimeout(ms);
const drag = async (x0, y0, x1, y1, steps = 8) => { await page.mouse.move(x0, y0); await page.mouse.down(); await page.mouse.move(x1, y1, { steps }); await page.mouse.up(); };
const shiftClick = async (x, y) => { await page.keyboard.down('Shift'); await page.mouse.click(x, y); await page.keyboard.up('Shift'); };
const ok = (name) => console.log('ok  ', name);
/** Opens a page and waits for the renderer; `settle` waits until the scene stops changing (fonts load, text re-measures). */
const open = async (q = '') => { await page.goto(URL0 + q); await page.waitForFunction(() => window.shephrdCanvas); await page.evaluate(() => window.shephrdCanvas.ready()); };
const settle = async () => { let last = '', same = 0; for (let i = 0; i < 40 && same < 3; i++) { await wait(80); const j = JSON.stringify(await scene()); same = j === last ? same + 1 : 0; last = j; } };

// 1. Empty canvas.
await open('?empty=1');
assert.equal((await log())[0].type, 'ready');
assert.deepEqual(await nodes(), []);
assert.equal(await page.locator('#empty').isVisible(), true);
await shot('01-empty'); ok('empty canvas shows the hint, posts ready');

// 2. Frame tool: key F, drag.
await page.keyboard.press('f');
assert.equal(await page.getAttribute('[data-tool=frame]', 'aria-pressed'), 'true');
await drag(300, 200, 700, 480);
let ns = await nodes();
assert.equal(ns.length, 1); assert.equal(ns[0].type, 'FRAME');
assert.deepEqual([ns[0].x, ns[0].y, ns[0].w, ns[0].h], [300 - 640, 200 - 400, 400, 280]);
assert.equal(await page.getAttribute('[data-tool=select]', 'aria-pressed'), 'true', 'tool returns to select');
await wait(60); assert.equal(await page.locator('#empty').isVisible(), false);
ok('frame tool draws a frame');
// A click (no drag) makes a default-size frame; a second one drawn over the first nests nothing (frames stay top level).
await page.keyboard.press('f'); await page.mouse.click(800, 120);
ns = await nodes(); assert.equal(ns.length, 2); assert.deepEqual([ns[1].w, ns[1].h], [240, 160]);

// 3. Text tool: click in frame, type, finish with Esc.
await page.keyboard.press('t');
await page.mouse.click(340, 240);
await page.keyboard.type('Hello canvas\nsecond line');
await page.keyboard.press('Escape');
ns = await nodes();
const text = ns.find((n) => n.type === 'TEXT');
assert.equal(text.props.text, 'Hello canvas\nsecond line'); assert.equal(text.parentId, ns[0].id); assert.ok(text.w > 50 && text.h > 30);
ok('text tool creates text inside the frame under the click');
// Text drag makes a fixed-width wrapping box; an empty one is discarded.
await page.keyboard.press('t'); await page.mouse.click(1000, 600); await page.keyboard.press('Escape');
assert.equal((await nodes()).filter((n) => n.type === 'TEXT').length, 1); ok('empty text is discarded');
await page.keyboard.press('t'); await drag(340, 340, 460, 380);
await page.keyboard.type('A fixed width box wraps long words onto new lines'); await page.keyboard.press('Escape');
const box = (await nodes()).filter((n) => n.type === 'TEXT')[1];
assert.equal(box.w, 120 / 1); assert.ok(box.h > 40, 'wrapped to several lines');
await shot('02-frame-text');

// 4. Image: paste (host → page), file chooser, and a drop.
const png = 'iVBORw0KGgoAAAANSUhEUgAAAAgAAAAICAYAAADED76LAAAAI0lEQVR4nGNk+M/wn4EIwDiqEAwYkYWIMYVRTNBkE8wogOEGAGPKCgN80s5DAAAAAElFTkSuQmCC';
assert.equal(await page.evaluate((p) => window.shephrdCanvas.paste({ png: p }), png), true);
let img = (await nodes()).find((n) => n.type === 'IMAGE');
assert.ok(img.props.src.startsWith('data:image/png;base64,')); assert.equal(img.w, 8);
await page.setInputFiles('#file', { name: 'swatch.png', mimeType: 'image/png', buffer: Buffer.from(png, 'base64') });
await page.waitForFunction(() => window.shephrdCanvas.getScene().nodes.filter((n) => n.type === 'IMAGE').length === 2);
const dt = await page.evaluateHandle((p) => { const d = new DataTransfer(); const b = Uint8Array.from(atob(p), (c) => c.charCodeAt(0)); d.items.add(new File([b], 'dropped.png', { type: 'image/png' })); return d; }, png);
await page.dispatchEvent('#wrap', 'drop', { dataTransfer: dt, clientX: 900, clientY: 300 });
await page.waitForFunction(() => window.shephrdCanvas.getScene().nodes.filter((n) => n.type === 'IMAGE').length === 3);
assert.equal(await page.evaluate(() => window.shephrdCanvas.paste({ svg: '<svg xmlns="http://www.w3.org/2000/svg" width="40" height="40"><circle cx="20" cy="20" r="18" fill="#1B7B80"/></svg>' })), true);
assert.equal(await page.evaluate(() => window.shephrdCanvas.paste({ html: '<p>Rich <b>text</b></p>' })), true);
assert.equal((await nodes()).filter((n) => n.type === 'IMAGE').length, 4);
assert.ok((await nodes()).some((n) => n.type === 'TEXT' && n.props.text === 'Rich text'));
await page.evaluate(() => window.shephrdCanvas._editor.fit());
await wait(100); await shot('03-images'); ok('image from paste, file input, drop; svg and html paste');

// 5. Select, shift, marquee, move, nudge, delete, undo.
await page.evaluate(() => { window.shephrdCanvas.load({ schemaVersion: 1, nodes: [
  { id: 'f', type: 'FRAME', name: 'F', x: 0, y: 0, w: 400, h: 300, parentId: null, props: { fill: '#fff' } },
  { id: 'a', type: 'RECT', name: 'A', x: 20, y: 20, w: 100, h: 80, parentId: 'f', props: { fill: '#1B7B80' } },
  { id: 'b', type: 'RECT', name: 'B', x: 160, y: 20, w: 100, h: 80, parentId: 'f', props: { fill: '#F59E0B' } },
  { id: 'c', type: 'RECT', name: 'C', x: 500, y: 40, w: 100, h: 80, parentId: null, props: { fill: '#8250DF' } },
] }); window.shephrdCanvas._editor.view = { x: 100, y: 100, z: 1 }; window.shephrdCanvas._editor.redraw(); });
await wait(50);
const at = (x, y) => [100 + x, 100 + y]; // world → screen at this view
await page.mouse.click(...at(60, 60)); assert.deepEqual(await sel(), ['a']);
await shiftClick(...at(200, 60)); assert.deepEqual((await sel()).sort(), ['a', 'b']);
await shiftClick(...at(200, 60)); assert.deepEqual(await sel(), ['a']);
await page.mouse.click(...at(450, 250)); assert.deepEqual(await sel(), [], 'click on empty clears');
await drag(...at(-30, -30), ...at(280, 130)); assert.deepEqual((await sel()).sort(), ['a', 'b'], 'marquee');
await shot('04-marquee-selection'); ok('select: click, shift, marquee');
await page.mouse.click(...at(450, 250));
await drag(...at(60, 60), ...at(90, 100)); // move a by (30, 40)
let a = (await nodes()).find((n) => n.id === 'a'); assert.deepEqual([a.x, a.y], [50, 60]);
await page.keyboard.press('ArrowRight'); await page.keyboard.press('ArrowRight'); await page.keyboard.press('Shift+ArrowDown');
a = (await nodes()).find((n) => n.id === 'a'); assert.deepEqual([a.x, a.y], [52, 70]); ok('move: drag and arrow nudge (1 / 10 with shift)');
// Drag a into the open canvas (out of the frame), then back in.
await drag(...at(110, 100), ...at(700, 200));
a = (await nodes()).find((n) => n.id === 'a'); assert.equal(a.parentId, null);
await drag(...at(700, 200), ...at(100, 100));
a = (await nodes()).find((n) => n.id === 'a'); assert.equal(a.parentId, 'f'); ok('move: dropping into / out of a frame reparents');
await page.keyboard.press('Delete'); assert.equal((await nodes()).some((n) => n.id === 'a'), false);
await page.keyboard.press('Meta+z'); await page.keyboard.press('Control+z'); // either modifier; one undoes, second also steps back
await page.keyboard.press('Control+Shift+z');
await page.keyboard.press('Control+z');
assert.equal((await nodes()).some((n) => n.id === 'a'), true); ok('delete + undo/redo');

// 6. Pan and zoom.
let v0 = await view();
await page.mouse.move(640, 400); await page.mouse.wheel(30, 50);
let v1 = await view(); const dk = 1 / Number(process.env.E2E_DSF || 1); assert.deepEqual([v1.x - v0.x, v1.y - v0.y, v1.z], [-30 * dk, -50 * dk, v0.z] /* wheel deltas are device px: half at 2x */); ok('pan: two-finger scroll');
await page.keyboard.down(' '); await drag(300, 300, 380, 340); await page.keyboard.up(' ');
let v2 = await view(); assert.deepEqual([v2.x - v1.x, v2.y - v1.y], [80, 40]); assert.equal(v2.z, v1.z);
assert.equal((await nodes()).find((n) => n.id === 'c').x, 500, 'panning does not move nodes'); ok('pan: space + drag');
const cursor = { x: 420, y: 260 };
const worldAt = (v) => ({ x: (cursor.x - v.x) / v.z, y: (cursor.y - v.y) / v.z });
const w0 = worldAt(v2);
await page.mouse.move(cursor.x, cursor.y); await page.keyboard.down('Meta'); await page.mouse.wheel(0, -200); await page.keyboard.up('Meta');
const v3 = await view(); assert.ok(v3.z > v2.z * 1.2, 'zooms in');
const w1 = worldAt(v3); assert.ok(Math.abs(w1.x - w0.x) < 0.01 && Math.abs(w1.y - w0.y) < 0.01, 'zoom is anchored to the cursor');
await page.keyboard.down('Control'); await page.mouse.wheel(0, 100); await page.keyboard.up('Control'); // pinch
assert.ok((await view()).z < v3.z); ok('zoom: pinch (ctrl-wheel) and ⌘-scroll, to cursor');
await page.evaluate(() => window.shephrdCanvas._editor.zoomAt(100, 100, 1e6)); assert.equal((await view()).z, 64);
await page.evaluate(() => window.shephrdCanvas._editor.zoomAt(100, 100, 1e-9)); assert.equal((await view()).z, 0.02); ok('zoom is clamped 2%–6400%');

// 7. Save is debounced and carries baseVersion; saved(v) advances it; load resets.
await page.evaluate(() => { window.__canvasLog.length = 0; window.shephrdCanvas.load({ schemaVersion: 1, version: 4, nodes: [{ id: 'r', type: 'RECT', name: 'R', x: 0, y: 0, w: 50, h: 50, parentId: null, props: { fill: '#1B7B80' } }] }); window.shephrdCanvas._editor.view = { x: 300, y: 300, z: 1 }; window.shephrdCanvas._editor.redraw(); });
await page.mouse.click(320, 320);
for (let i = 0; i < 5; i++) await page.keyboard.press('ArrowRight');
await wait(100); assert.equal((await log()).filter((m) => m.type === 'save').length, 0, 'not yet');
await wait(900);
let saves = (await log()).filter((m) => m.type === 'save');
assert.equal(saves.length, 1, 'one debounced save'); assert.equal(saves[0].baseVersion, 4); assert.equal(saves[0].scene.nodes[0].x, 5); assert.equal(saves[0].scene.schemaVersion, 1);
await page.keyboard.press('ArrowRight'); await wait(900);
saves = (await log()).filter((m) => m.type === 'save'); assert.equal(saves[1].baseVersion, 5, 'saved() advanced the base version');
assert.ok((await log()).some((m) => m.type === 'selection' && m.count === 1)); ok('save debounced with scene + baseVersion; selection messages');

// 8. Copy payloads and bad loads.
const svg = await page.evaluate(() => window.shephrdCanvas.getSelectionSvg());
assert.match(svg, /^<svg[^>]*xmlns=/); assert.match(svg, /width="50"/);
const pngB64 = await page.evaluate(() => window.shephrdCanvas.getSelectionPng());
assert.equal(Buffer.from(pngB64, 'base64').subarray(1, 4).toString(), 'PNG');
await page.evaluate(() => { window.__canvasLog.length = 0; });
await page.keyboard.press('Control+c'); await wait(200);
const copy = (await log()).find((m) => m.type === 'copy'); assert.ok(copy && copy.svg && copy.png);
assert.equal(await page.evaluate(() => window.shephrdCanvas.load('{"schemaVersion":3,"nodes":[]}')), false);
assert.equal((await log()).find((m) => m.type === 'error').message.startsWith('load: unsupported schemaVersion'), true);
assert.equal((await nodes()).length, 1, 'a bad load leaves the canvas untouched'); ok('copy/getSelectionSvg/Png and error messages');

// 9. Sample (auto-layout), both themes, round trip.
await open(); await settle();
const before = await scene();
await page.evaluate((s) => window.shephrdCanvas.load(s), before);
assert.deepEqual(await scene(), before, 'load(getScene()) is the identity');
const card = before.nodes.find((n) => n.id === 'card');
assert.ok(card.h > 200, 'hug-height auto-layout frame grew'); assert.ok(before.nodes.find((n) => n.id === 'b2').x > before.nodes.find((n) => n.id === 'b1').x, 'row laid out');
await wait(150); await shot('05-sample-light');
await page.evaluate(() => window.shephrdCanvas.setTheme('dark')); await wait(100); await shot('06-sample-dark'); ok('auto-layout renders and round-trips; light/dark');
await page.evaluate(() => window.shephrdCanvas.setTheme('light'));

// 10. break-ui: 1000 nodes, huge text, extreme zoom.
await open('?stress=1000');
await page.waitForFunction(() => window.shephrdCanvas.getScene().nodes.length > 1000);
const ms = await page.evaluate(() => { const e = window.shephrdCanvas._editor; const t = performance.now(); for (let i = 0; i < 20; i++) { e.view.x -= 7; e.draw(); } return (performance.now() - t) / 20; });
console.log(`      1000 nodes (fit view): ${ms.toFixed(1)} ms/frame`); assert.ok(ms < 40);
await shot('08-1000-nodes');
const hit = await page.evaluate(() => { const e = window.shephrdCanvas._editor; const t = performance.now(); for (let i = 0; i < 200; i++) e.scene.hit(100 + i, 100); return (performance.now() - t) / 200; });
assert.ok(hit < 5); ok(`1000 nodes: hit-test ${hit.toFixed(2)} ms`);
await page.evaluate(() => { const e = window.shephrdCanvas._editor; e.view = { x: -2000, y: -1500, z: 8 }; const t = performance.now(); e.draw(); window.__zoomMs = performance.now() - t; });
await shot('09-1000-nodes-zoomed'); ok('8x zoom into 1000 nodes');
await page.evaluate(() => window.shephrdCanvas.load({ schemaVersion: 1, nodes: [
  { id: 'f', type: 'FRAME', name: 'A frame with a very long name that should be clipped by its own width instead of running off', x: 0, y: 0, w: 360, h: 420, parentId: null, props: { fill: '#fff' } },
  { id: 'h', type: 'TEXT', name: 'h', x: 12, y: 12, w: 336, h: 0, parentId: 'f', props: { text: 'Pneumonoultramicroscopicsilicovolcanoconiosis-Pneumonoultramicroscopicsilicovolcanoconiosis', fontSize: 28, fontWeight: 700 } },
  { id: 'e', type: 'TEXT', name: 'e', x: 12, y: 150, w: 336, h: 0, parentId: 'f', props: { text: 'こんにちは世界 🌍 مرحبا עולם ' + 'emoji 👩‍👩‍👧‍👦 '.repeat(8), fontSize: 16 } },
  { id: 'big', type: 'TEXT', name: 'big', x: 420, y: 0, w: 600, h: 0, parentId: null, props: { text: 'lorem ipsum dolor sit amet '.repeat(40000), fontSize: 14 } },
  { id: 'z', type: 'RECT', name: 'zero', x: 0, y: 0, w: 0, h: 0, parentId: null, props: {} },
  { id: 'huge', type: 'RECT', name: 'huge', x: -1e7, y: -1e7, w: 2e7, h: 2e7, parentId: null, props: { fill: 'rgba(27,123,128,.05)' } },
] }));
const t0 = await page.evaluate(() => { const e = window.shephrdCanvas._editor; const t = performance.now(); e.view = { x: 20, y: 40, z: 1 }; e.draw(); return performance.now() - t; });
console.log(`      huge text (1M chars) first draw ${t0.toFixed(0)} ms`); assert.ok(t0 < 15000, 'a 1M-character text node must not hang the page'); // ~5 s on this CPU-only box: a known cost, see the PR
await page.evaluate(() => window.shephrdCanvas._editor.fit(['f'])); await wait(100); await shot('10-worst-case-text'); ok('huge, long-word, CJK/RTL/emoji text; zero and gigantic nodes');
await open('?empty=1');
await page.evaluate(() => window.shephrdCanvas.load({ schemaVersion: 1, nodes: [] })); await settle();; assert.equal(await page.locator('#empty').isVisible(), true);
await page.evaluate(() => window.shephrdCanvas._editor.undo()); await page.keyboard.press('Delete'); await page.keyboard.press('Meta+a');

// 10a. A Figma canvas (F5): imported nodes are read-only, annotations are not; images arrive by hash; reveal; the hand tool.
{
  const HASH = 'e'.repeat(64), PNG1 = 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==';
  const f = (id, type, x, y, w, h, parentId, props) => ({ id, type, name: id, x, y, w, h, parentId, props: { figma: true, figmaId: id, figmaType: type, ...props } });
  const longName = 'Onboarding / Welcome back — a screen with a really, really long frame name that must be clipped';
  const nodesF = [f('F1', 'FRAME', 0, 0, 390, 844, null, { fill: '#FFFFFF', radius: 24 }), { ...f('T1', 'TEXT', 24, 40, 340, 60, 'F1', { text: longName, fontSize: 24, fontWeight: 700, color: '#0A1112' }), name: longName },
    f('I1', 'IMAGE', 24, 120, 342, 200, 'F1', { assetHash: HASH, assetExt: 'png', fit: 'cover' }), f('B1', 'RECT', 24, 700, 342, 56, 'F1', { fill: '#1B7B80', radius: 14 }),
    f('F2', 'FRAME', 470, 0, 390, 844, null, { fill: '#F2F5F5' })];
  await open('?empty=1');
  await page.evaluate((n) => window.shephrdCanvas.load({ schemaVersion: 1, version: 3, nodes: n }), nodesF); await settle();
  assert.ok(await page.waitForFunction(() => window.__canvasLog.some((m) => m.type === 'assets'), null, { timeout: 5000 }).then(() => true), 'the page asks the host for the image');
  assert.deepEqual((await log()).find((m) => m.type === 'assets').hashes, [HASH]);
  assert.equal(await page.evaluate(([h, b]) => window.shephrdCanvas.provideAsset(h, b), [HASH, PNG1]), true);
  assert.equal(await page.evaluate(() => window.shephrdCanvas.provideAsset('zz', 'AAAA')), false, 'a bad hash is refused');
  assert.equal(await page.evaluate((h) => window.shephrdCanvas.provideAsset(h, btoa('not an image at all')), 'f'.repeat(64)), false, 'bytes that are no raster are refused');
  await page.evaluate(() => window.shephrdCanvas._editor.fit()); await wait(150);
  const before = JSON.stringify(await nodes());
  const saves = (await log()).filter((m) => m.type === 'save').length;
  const at = await page.evaluate(() => { const e = window.shephrdCanvas._editor; const p = e.toScreen(100, 700); return p; });
  await drag(at.x, at.y, at.x + 120, at.y + 90); await page.keyboard.press('ArrowRight'); await page.keyboard.press('Delete'); await wait(800);
  assert.equal(JSON.stringify(await nodes()), before, 'dragging, nudging and deleting Figma nodes changes nothing');
  assert.equal((await log()).filter((m) => m.type === 'save').length, saves, '... and nothing is saved');
  assert.ok((await sel()).length > 0, 'they can still be selected');
  await shot('11-figma-readonly');
  // An annotation is the user's: marked local, editable, saved.
  await page.keyboard.press('Escape'); await page.keyboard.press('t'); await page.mouse.click(at.x + 20, at.y - 300); await page.keyboard.type('check spacing'); await page.keyboard.press('Meta+Enter'); await wait(900);
  const mine = (await nodes()).find((n) => n.props.text === 'check spacing');
  assert.ok(mine && mine.props.local === true && !mine.props.figma, 'a note on a Figma canvas is local');
  // reveal: selects and brings a node into view.
  await page.evaluate(() => window.shephrdCanvas._editor.zoomAt(100, 100, 0.05));
  assert.equal(await page.evaluate(() => window.shephrdCanvas.reveal('F2')), true);
  assert.deepEqual(await sel(), ['F2']); assert.ok((await view()).z > 0.1);
  assert.equal(await page.evaluate(() => window.shephrdCanvas.reveal('nope')), false);
  // hand tool: a plain drag pans and selects nothing.
  await page.keyboard.press('h'); assert.equal(await page.getAttribute('[data-tool=hand]', 'aria-pressed'), 'true');
  const v0 = await view(); await drag(600, 400, 680, 440); const v1 = await view();
  assert.deepEqual([v1.x - v0.x, v1.y - v0.y], [80, 40], 'the hand tool pans');
  await page.keyboard.press('v'); assert.equal(await page.getAttribute('[data-tool=select]', 'aria-pressed'), 'true', 'V returns to select'); await wait(100); await shot('12-figma-toolbar'); ok('figma nodes are read-only, annotations are local, images arrive by hash, reveal and hand work');
}

// 10b. Failures are reported, never a silent hang: a missing wasm rejects ready()/load() and posts an `error` to the host; a wasm
// that never answers is cut off by the start-up watchdog, and the error names the stage the page stopped at.
for (const mode of ['missing', 'hung']) {
  const bad = await browser.newPage({ viewport: { width: 800, height: 600 } });
  await bad.addInitScript(() => { window.__bootTimeoutMs = 3000; });
  await bad.route('**/canvaskit-*.wasm', (route) => (mode === 'missing' ? route.fulfill({ status: 404, body: 'gone' }) : new Promise(() => {})));
  await bad.goto(URL0); await bad.waitForFunction(() => window.shephrdCanvas);
  const r = await bad.evaluate(async () => { try { await window.shephrdCanvas.ready(); return 'resolved'; } catch (e) { return 'rejected: ' + e.message; } });
  assert.match(r, /^rejected: /, `${mode}: ready() rejects`);
  if (mode === 'hung') assert.match(r, /did not start within 3s \(stopped after: .*engine: getCanvasKit/, 'the watchdog names the stage');
  const msgs = (await bad.evaluate(() => window.__canvasLog)).filter((m) => m.type === 'error');
  assert.ok(msgs.some((m) => /renderer failed to start/.test(m.message)), `${mode}: the host got an error message: ${JSON.stringify(msgs)}`);
  assert.equal(await bad.evaluate(() => document.getElementById('empty').firstChild.textContent), 'The canvas could not start');
  assert.equal(await bad.evaluate(() => window.shephrdCanvas.load({ schemaVersion: 1, nodes: [] })), true, 'load() itself parses fine');
  await bad.evaluate(() => window.shephrdCanvas.load('{not json'));
  assert.ok((await bad.evaluate(() => window.__canvasLog)).some((m) => m.type === 'error' && /load/.test(m.message)), 'a bad scene is reported too');
  await bad.close(); ok(`${mode} wasm: ready() rejects and the host gets an error`);
}

// 11. Offline, and no CSP trouble.
const outside = requests.filter((u) => !u.startsWith(URL0) && !u.startsWith('data:') && !u.startsWith('blob:'));
assert.deepEqual(outside, [], 'the page loads nothing from the network');
assert.deepEqual(problems.filter((p) => !/Failed to load resource/.test(p)), [], 'no console errors or CSP violations'); ok('no network requests, no console errors');
await browser.close(); stop();
