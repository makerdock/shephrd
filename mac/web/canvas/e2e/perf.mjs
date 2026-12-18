// Lazy loading and cold vs cached open, measured in Chromium (Linux, software GL) against the committed build output:
//   node e2e/perf.mjs  [dir]      (INSTABOX_HEADLESS=1 ok)
// 1. Before the host calls load(), no .wasm and no renderer chunk is requested. 2. First open (empty HTTP cache) vs reopen in the same
// browser profile (the content-hashed files come from the cache: zero requests for them). Times: page navigation start to first frame.
import { chromium } from 'playwright-core';
import assert from 'node:assert/strict';
import { gzipSync } from 'node:zlib';
import { readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { serve } from '../serve.mjs';

const dir = process.argv[2] || '../../Sources/Shephrd/Resources/Canvas';
const reqs = [];
const server = await serve(dir, { onRequest: (p) => reqs.push(p) });
const url = `http://localhost:${server.port}/`;
const scene = { schemaVersion: 1, nodes: [
  { id: 'f', type: 'FRAME', name: 'Card', x: 0, y: 0, w: 320, h: 0, parentId: null, props: { fill: '#FFFFFF', radius: 16, layout: { mode: 'VERTICAL', gap: 12, padding: 20, hugH: true } } },
  { id: 't', type: 'TEXT', name: 'Title', x: 0, y: 0, w: 0, h: 0, parentId: 'f', props: { text: 'Weekly digest', fontSize: 22, fontWeight: 700, autoW: true } },
] };
const ARGS = ['--no-sandbox', '--use-gl=angle', '--use-angle=swiftshader', '--enable-unsafe-swiftshader'];
const browser = await chromium.launch({ executablePath: process.env.CHROMIUM || '/usr/bin/chromium', headless: true, args: ARGS });

// 1. Lazy: the page alone (no load) fetches no wasm and no renderer chunk.
{
  const ctx = await browser.newContext(); const page = await ctx.newPage(); reqs.length = 0;
  await page.goto(url); await page.waitForFunction(() => window.shephrdCanvas); await page.waitForTimeout(500);
  const early = reqs.filter((p) => /\.wasm$|\.ttf$/.test(p));
  const earlyJs = reqs.filter((p) => p.endsWith('.js')).map((p) => `${p.slice(1)} ${readFileSync(join(dir, p)).length} B`);
  assert.deepEqual(early, [], 'no wasm or font loads before the page has something to draw');
  assert.ok(earlyJs.every((x) => Number(x.split(' ')[1]) < 8000), 'only the tiny entry code loads early');
  console.log(`lazy: before load() the page fetched ${reqs.length} files, no .wasm, no fonts; js: ${earlyJs.join(', ')}`);
  await ctx.close();
}

// 2. Cold vs cached open.
const openOnce = async (ctx) => {
  const page = await ctx.newPage(); reqs.length = 0;
  const t0 = Date.now();
  await page.goto(url);
  const t1 = Date.now();
  await page.evaluate(async (sc) => { window.shephrdCanvas.load(sc); await window.shephrdCanvas.ready(); await new Promise((r) => requestAnimationFrame(() => requestAnimationFrame(r))); }, scene);
  const t2 = Date.now();
  const heavyList = reqs.filter((p) => /\.wasm$|\.ttf$|^\/chunk-/.test(p)); const heavy = heavyList.length; if (process.env.VERBOSE) console.log('  heavy:', heavyList.join(' '));
  const png = await page.screenshot(); // keep the compositor honest: the frame is on screen
  await page.close();
  return { navMs: t1 - t0, firstFrameMs: t2 - t0, heavyRequests: heavy, png: png.length };
};
const median = (a) => [...a].sort((x, y) => x - y)[Math.floor(a.length / 2)];
const cold = [], warm = [];
for (let i = 0; i < 3; i++) {
  // A new on-disk profile (empty cache), then the same profile again: the hashed files come from Chromium's disk cache.
  const profile = mkdtempSync(join(tmpdir(), 'canvas-perf-'));
  const ctx = await chromium.launchPersistentContext(profile, { executablePath: process.env.CHROMIUM || '/usr/bin/chromium', headless: true, args: ARGS });
  cold.push(await openOnce(ctx));
  warm.push(await openOnce(ctx));
  await ctx.close(); rmSync(profile, { recursive: true, force: true });
}
const line = (n, r) => `${n}: first frame median ${median(r.map((x) => x.firstFrameMs))} ms (runs ${r.map((x) => x.firstFrameMs).join(', ')}); heavy files requested from the server: ${r[0].heavyRequests}`;
console.log(line('first open ', cold)); console.log(line('cached open', warm));
assert.ok(warm.every((w) => w.heavyRequests === 0), 'a reopen serves the hashed js/wasm/fonts from the cache');

const files = readdirSync(dir).map((f) => { const b = readFileSync(join(dir, f)); return { f, raw: b.length, gz: gzipSync(b, { level: 9 }).length }; });
const sum = (a, k) => a.reduce((s, x) => s + x[k], 0);
const kb = (n) => (n / 1024).toFixed(0) + ' KB';
const js = files.filter((x) => x.f.endsWith('.js')), wasm = files.filter((x) => x.f.endsWith('.wasm')), fonts = files.filter((x) => x.f.endsWith('.ttf'));
console.log(`sizes (raw / gzip): js ${kb(sum(js, 'raw'))} / ${kb(sum(js, 'gz'))}, wasm ${kb(sum(wasm, 'raw'))} / ${kb(sum(wasm, 'gz'))}, fonts ${kb(sum(fonts, 'raw'))} / ${kb(sum(fonts, 'gz'))}, total ${kb(sum(files, 'raw'))} / ${kb(sum(files, 'gz'))}`);
for (const w of wasm) console.log(`  ${w.f}  ${kb(w.raw)} / ${kb(w.gz)}`);
await browser.close(); await server.close();
