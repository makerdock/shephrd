// End-to-end check of the page's edit ops (Figma-like M1) in a real browser, against the stand-in server (standin-ops.mjs, which runs
// the real shared applyCanvasOps). Usage: node e2e/ops.mjs. Writes screenshots/ops-*.png (and the frames of the demo GIF).
import { chromium } from 'playwright-core';
import assert from 'node:assert/strict';
import { mkdirSync, copyFileSync } from 'node:fs';
import { build } from '../build.mjs';
import { serve } from '../serve.mjs';
import { standinServer } from '../standin-ops.mjs';

mkdirSync('screenshots', { recursive: true });
const OUT = process.env.E2E_OUT || 'e2e/out-ops';
await build({ out: OUT, quiet: true });
const st = standinServer();
const server = await serve(OUT, { inject: '<script src="dev-host.js"></script>', standin: st });
copyFileSync('dev-host.js', `${OUT}/dev-host.js`);
const URL0 = `http://localhost:${server.port}/`;

const browser = await chromium.launch({ executablePath: process.env.CHROMIUM || '/usr/bin/chromium', headless: true, args: ['--no-sandbox', '--use-gl=angle', '--use-angle=swiftshader', '--enable-unsafe-swiftshader'] });
const page = await browser.newPage({ viewport: { width: 900, height: 560 }, deviceScaleFactor: 1 });
const problems = [];
page.on('console', (m) => { if (['error', 'warning'].includes(m.type())) problems.push(m.text()); });
page.on('pageerror', (e) => problems.push(String(e)));

const wait = (ms) => page.waitForTimeout(ms);
const shot = (name) => page.screenshot({ path: `screenshots/ops-${name}.png` });
const ok = (name) => console.log('ok  ', name);
const pageNodes = () => page.evaluate(() => window.shephrdCanvas.getScene().nodes);
const log = () => page.evaluate(() => window.__canvasLog.map((m) => m.type));
const drag = async (x0, y0, x1, y1) => { await page.mouse.move(x0, y0); await page.mouse.down(); await page.mouse.move(x1, y1, { steps: 8 }); await page.mouse.up(); };
const until = async (fn, what) => { for (let i = 0; i < 60; i++) { if (await fn()) return; await wait(50); } assert.fail(`timed out: ${what}`); };
const x = (id, list) => list.find((n) => n.id === id).x;

const scene = { schemaVersion: 1, nodes: [
  { id: 'f', type: 'FRAME', name: 'Card', x: 0, y: 0, w: 420, h: 260, parentId: null, props: { fill: '#FFFFFF', radius: 14 } },
  { id: 'a', type: 'RECT', name: 'Teal', x: 24, y: 24, w: 110, h: 90, parentId: 'f', props: { fill: '#1B7B80', radius: 10 } },
  { id: 'b', type: 'RECT', name: 'Amber', x: 160, y: 24, w: 110, h: 90, parentId: 'f', props: { fill: '#F59E0B', radius: 10 } },
  { id: 'c', type: 'ELLIPSE', name: 'Dot', x: 300, y: 24, w: 90, h: 90, parentId: 'f', props: { fill: '#8250DF' } },
] };
/** Opens the page (stand-in host, no scene yet), then loads `scene` the way the Mac host would. */
async function open(ops) {
  await page.goto(URL0 + '?empty=1');
  await page.waitForFunction(() => window.shephrdCanvas);
  await page.evaluate(() => window.shephrdCanvas.ready());
  await page.evaluate(async ([s, ops]) => {
    await fetch('/__host/reset', { method: 'POST', body: JSON.stringify({ scene: s, version: 1 }) });
    window.shephrdCanvas.load(s, 1, ops ? { ops: true } : undefined);
    window.shephrdCanvas._editor.view = { x: 80, y: 120, z: 1.3 };
    window.shephrdCanvas._editor.redraw();
  }, [scene, ops]);
  await wait(300);
}
const at = (wx, wy) => [80 + wx * 1.3, 120 + wy * 1.3];
const disabled = (id) => page.evaluate((i) => document.getElementById(i).disabled, id);

// 1. Flag on: drag a rect, undo, redo.
await open(true);
assert.equal(await disabled('undo'), true); assert.equal(await disabled('redo'), true);
await shot('1-before');
await drag(...at(80, 70), ...at(80 + 120, 70 + 60)); // moves 'a' by (120, 60) world units
await until(async () => st.version === 2, 'the edit reached the server');
let n = await pageNodes();
assert.ok(x('a', n) > 100, 'the page shows the move');
assert.equal(st.scene.nodes.find((q) => q.id === 'a').x, x('a', n), 'the server has the same x');
assert.deepEqual(st.calls.map((c) => c.ops.map((o) => o.op)), [['update']], 'one update op, no save message');
assert.equal(await disabled('undo'), false); assert.equal(await disabled('redo'), true);
assert.ok(!(await log()).includes('save'), 'no whole-scene save in ops mode');
await shot('2-edited'); ok('a drag is sent as one update op; the server and the page agree');

await page.click('#undo');
await until(async () => st.version === 3 && x('a', await pageNodes()) === 24, 'undo reached the server and the page');
n = await pageNodes();
assert.equal(x('a', n), 24); assert.equal(st.scene.nodes.find((q) => q.id === 'a').x, 24);
assert.equal(await disabled('undo'), true); assert.equal(await disabled('redo'), false);
await shot('3-undone'); ok('undo applies the inverse op: the rect is back, Undo disables, Redo enables');

await page.keyboard.press('Control+Shift+z');
await until(async () => st.version === 4 && x('a', await pageNodes()) > 100, 'redo reached the server and the page');
assert.ok(x('a', await pageNodes()) > 100); assert.equal(await disabled('redo'), true);
await shot('4-redone'); ok('redo (⇧⌘Z) puts it back');

// 2. Delete + undo restores the node (a restore op).
await page.mouse.click(...at(215, 70)); // select 'b'
await page.keyboard.press('Backspace');
await until(async () => !st.scene.nodes.some((q) => q.id === 'b'), 'delete reached the server');
await page.keyboard.press('Control+z');
await until(async () => st.scene.nodes.some((q) => q.id === 'b') && (await pageNodes()).some((q) => q.id === 'b'), 'undo restored b');
assert.ok((await pageNodes()).some((q) => q.id === 'b')); ok('delete then undo restores the node');

// 3. Someone else edits meanwhile: 409, refetch, retry, merged scene on the page.
const before = st.calls.length;
st.foreign([{ op: 'add', node: { id: 'theirs', type: 'RECT', name: 'Theirs', x: 40, y: 150, w: 150, h: 60, parentId: 'f', props: { fill: '#D1343A', radius: 8 } } }]);
await page.mouse.click(...at(335, 70)); // select 'c'
await page.keyboard.press('Shift+ArrowDown');
await until(async () => st.calls.length >= before + 2 && (await pageNodes()).some((q) => q.id === 'theirs'), 'the retry and the merged page');
const bases = st.calls.slice(before).map((c) => c.baseVersion);
assert.equal(bases[1], bases[0] + 1, 'stale base, then a retry on the version the server reported');
n = await pageNodes();
assert.ok(n.some((q) => q.id === 'theirs'), 'their node appears on the page');
assert.equal(st.scene.nodes.find((q) => q.id === 'c').y, n.find((q) => q.id === 'c').y);
await shot('5-after-409'); ok('409: refetch, retry, and the page shows both edits');

// 4. The server refuses ops (flag off there): the page falls back to whole-scene saves.
st.enabled = false;
await page.keyboard.press('ArrowRight');
await until(async () => (await log()).includes('save'), 'fallback save');
ok('ops off on the server (404): the page falls back to saves');

// 5. Flag off (the host loads without { ops: true }): saves, local undo, not one ops message.
await open(false);
await drag(...at(80, 70), ...at(80 + 120, 70 + 60));
await until(async () => (await log()).includes('save'), 'a save');
await page.click('#undo');
await until(async () => x('a', await pageNodes()) === 24, 'local undo');
await wait(900);
const types = await log();
assert.ok(!types.includes('ops') && !types.includes('refetch'), `no ops traffic with the flag off (${types})`);
assert.equal(st.calls.length, 0, 'the server saw nothing');
ok('flag off: unchanged — saves and local undo, no ops or refetch messages');

// 6. Flag off, a stored v2 scene: the page must never rewrite it as v1 or drop pages, styles and variables.
const v2 = { ...scene, schemaVersion: 2, pages: [{ id: 'p1', name: 'One' }, { id: 'p2', name: 'Two' }], styles: [{ id: 's1', kind: 'FILL', name: 'Brand', value: [{ type: 'SOLID', color: '#1B7B80' }] }], variables: [{ id: 'v1', name: 'gap', type: 'NUMBER', value: 8 }] };
await page.goto(URL0 + '?empty=1');
await page.waitForFunction(() => window.shephrdCanvas);
await page.evaluate((s) => { window.shephrdCanvas.load(s, 3); }, v2);
await page.evaluate(() => window.shephrdCanvas.ready());
await wait(200);
await page.evaluate(() => { window.shephrdCanvas._editor.view = { x: 80, y: 120, z: 1.3 }; window.shephrdCanvas._editor.redraw(); });
await drag(...at(80, 70), ...at(80 + 40, 70 + 20));
await until(async () => (await log()).includes('save'), 'a save of the v2 scene');
const saved = await page.evaluate(() => window.__lastSave.scene);
assert.equal(saved.schemaVersion, 2); assert.deepEqual(saved.pages, v2.pages); assert.deepEqual(saved.styles, v2.styles); assert.deepEqual(saved.variables, v2.variables);
ok('flag off, v2 scene: the save keeps schemaVersion 2, pages, styles and variables');

await browser.close(); await server.close();
assert.deepEqual(problems, [], `console problems: ${problems.join('\n')}`);
console.log('all ops e2e checks passed');
