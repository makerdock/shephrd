#!/usr/bin/env node
// Checks every official mark against the vendor's own file, independently of the app's drawing code: Chromium renders the
// file kept in assets/harness/official/ (placed with the mark's recorded fit: a scale and a translate), the same pipeline as the
// app (the generated paths in marks.json order, rasterized by render.mjs) renders the mark, and the two are compared pixel by pixel
// at 16, 24 and 48 px. Writes the comparison sheet and the diff table.
//
//   node assets/harness/verify-official.mjs [outDir]     (default: docs/screens/harness-marks; needs `chromium` on PATH)
//
// Shape is compared, not colour: the app tints the mark, the vendor's file has its own fills (and OpenCode's inner block is a
// grey of its own, drawn at 0.3 opacity in the app), so both sides are reduced to coverage (alpha). Mismatch = a pixel whose
// coverage differs by more than 50%. The gate (exit 1) is at 48 px: under 1.0% mismatched pixels (a clear disagreement: coverage differing by over 50%) and a mean coverage difference under 2%, which leaves room for the two rasterizers' anti-aliasing.
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import zlib from 'node:zlib';
import { execFileSync } from 'node:child_process';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { MARKS, Canvas, drawMark, text } from './render.mjs';
import { flatten, insideNonZero } from './svgpath.mjs';

const here = path.dirname(fileURLToPath(import.meta.url));
const outDir = process.argv[2] ?? path.join(here, '..', '..', 'docs', 'screens', 'harness-marks');
const SIZES = [16, 24, 48];
const official = Object.values(MARKS).filter((m) => m.kind === 'fill');

/** Minimal PNG reader: 8-bit RGB or RGBA, non-interlaced. → { w, h, rgba }. */
function readPng(buf) {
  let p = 8, w = 0, h = 0, ct = 0;
  const idat = [];
  while (p < buf.length) {
    const len = buf.readUInt32BE(p), type = buf.toString('latin1', p + 4, p + 8), body = buf.subarray(p + 8, p + 8 + len);
    if (type === 'IHDR') { w = body.readUInt32BE(0); h = body.readUInt32BE(4); ct = body[9]; if (body[8] !== 8 || body[12] !== 0) throw new Error('png: unsupported'); }
    if (type === 'IDAT') idat.push(body);
    p += 12 + len;
  }
  const bpp = ct === 6 ? 4 : ct === 2 ? 3 : 0;
  if (!bpp) throw new Error(`png: color type ${ct}`);
  const raw = zlib.inflateSync(Buffer.concat(idat)), stride = w * bpp, out = Buffer.alloc(h * stride);
  for (let y = 0; y < h; y++) {
    const f = raw[y * (stride + 1)];
    for (let x = 0; x < stride; x++) {
      const v = raw[y * (stride + 1) + 1 + x], a = x >= bpp ? out[y * stride + x - bpp] : 0, b = y ? out[(y - 1) * stride + x] : 0, c = x >= bpp && y ? out[(y - 1) * stride + x - bpp] : 0;
      const pr = f === 0 ? 0 : f === 1 ? a : f === 2 ? b : f === 3 ? (a + b) >> 1 : (() => { const q = a + b - c, pa = Math.abs(q - a), pb = Math.abs(q - b), pc = Math.abs(q - c); return pa <= pb && pa <= pc ? a : pb <= pc ? b : c; })();
      out[y * stride + x] = (v + pr) & 255;
    }
  }
  const rgba = new Uint8Array(w * h * 4);
  for (let i = 0; i < w * h; i++) for (let c = 0; c < 4; c++) rgba[i * 4 + c] = c === 3 && bpp === 3 ? 255 : out[i * bpp + c];
  return { w, h, rgba };
}

/** The vendor's file, rendered by Chromium at each size: placed by the recorded fit, scaled from the 16-unit tile. → alpha planes [0..1]. */
function chromiumCoverage(m, scratch) {
  const o = m.official, f = m.fit, [vx, vy, vw, vh] = o.viewBox;
  const url = pathToFileURL(path.join(here, 'official', o.file)).href;
  const gap = 8, cell = (s) => s + gap;
  let x = 0;
  const places = SIZES.map((S) => { const at = x; x += cell(S); return { S, at }; });
  const imgs = places.map(({ S, at }) => {
    const k = S / 16;
    return `<img src="${url}" style="position:absolute;left:${at + (f.tx + vx * f.s) * k}px;top:${(f.ty + vy * f.s) * k}px;width:${vw * f.s * k}px;height:${vh * f.s * k}px">`;
  }).join('');
  const html = path.join(scratch, `${m.id}.html`);
  fs.writeFileSync(html, `<!doctype html><meta charset=utf-8><style>html,body{margin:0;background:transparent;overflow:hidden}</style>${imgs}`);
  const png = path.join(scratch, `${m.id}.png`);
  const W = x + 40, H = 120;
  execFileSync('chromium', ['--headless=new', '--no-sandbox', '--disable-gpu', '--hide-scrollbars', '--force-device-scale-factor=1', '--allow-file-access-from-files', '--default-background-color=00000000', `--window-size=${W},${H}`, `--screenshot=${png}`, pathToFileURL(html).href], { stdio: 'ignore', timeout: 60000 });
  const img = readPng(fs.readFileSync(png));
  return Object.fromEntries(places.map(({ S, at }) => {
    const plane = new Float64Array(S * S);
    for (let yy = 0; yy < S; yy++) for (let xx = 0; xx < S; xx++) plane[yy * S + xx] = img.rgba[(yy * img.w + at + xx) * 4 + 3] / 255;
    return [S, plane];
  }));
}

/** The app's mark (the generated paths, as render.mjs draws them), reduced to coverage: every layer at full strength, 4×4 supersampled. */
function appCoverage(m, S) {
  const k = S / 16, N = 4;
  const polys = m.layers.map((l) => flatten(l.cmds).map((p) => p.map(([x, y]) => [x * k, y * k])));
  const plane = new Float64Array(S * S);
  for (let y = 0; y < S; y++) for (let x = 0; x < S; x++) {
    let n = 0;
    for (let sy = 0; sy < N; sy++) for (let sx = 0; sx < N; sx++) if (polys.some((pl) => insideNonZero(pl, x + (sx + 0.5) / N, y + (sy + 0.5) / N))) n++;
    plane[y * S + x] = n / (N * N);
  }
  return plane;
}

function compare(a, b) {
  let sum = 0, bad = 0;
  for (let i = 0; i < a.length; i++) { const d = Math.abs(a[i] - b[i]); sum += d; if (d > 0.5) bad++; }
  return { mean: sum / a.length, mismatch: bad / a.length };
}

const scratch = fs.mkdtempSync(path.join(os.tmpdir(), 'harness-verify-'));
const results = [];
const planes = {};
for (const m of official) {
  const chrome = chromiumCoverage(m, scratch);
  planes[m.id] = {};
  for (const S of SIZES) {
    const app = appCoverage(m, S);
    planes[m.id][S] = { app, chrome: chrome[S] };
    results.push({ id: m.id, name: m.name, S, ...compare(app, chrome[S]) });
  }
}
fs.rmSync(scratch, { recursive: true, force: true });

// ---- Sheet: per ground, per official mark: the app's mark (tile and glyph) | the vendor's file (its coverage in the text colour),
// at 16, 24 and 48 px, then the 48 px difference (red = the two disagree).
const grounds = [
  { name: 'LIGHT', bg: '#FFFFFF', text: '#1F2328', faint: '#6E7781' },
  { name: 'DARK', bg: '#17191C', text: '#E6E8EB', faint: '#8B929B' },
];
const hex = (h) => [parseInt(h.slice(1, 3), 16), parseInt(h.slice(3, 5), 16), parseInt(h.slice(5, 7), 16)];
const rowH = 76, band = 44 + official.length * rowH, left = 150;
const colX = { 16: left + 80, 24: left + 150, 48: left + 240 }, diffX = left + 420, W = diffX + 130;
const cv = new Canvas(W, band * grounds.length, '#FFFFFF');
const plot = (plane, S, ox, oy, rgb, only) => {
  for (let y = 0; y < S; y++) for (let x = 0; x < S; x++) { const a = plane[y * S + x]; if (a > 0) cv.paint(ox + x, oy + y, ox + x + 1, oy + y + 1, rgb, a, () => true); }
};
grounds.forEach((g, gi) => {
  const top = gi * band;
  cv.paint(0, top, W, top + band, hex(g.bg), 1, () => true);
  text(cv, `${g.name}: APP / OFFICIAL FILE`, 12, top + 8, 2, g.faint);
  for (const S of SIZES) {
    text(cv, `${S}`, colX[S], top + 24, 2, g.faint);
  }
  text(cv, 'DIFF 48', diffX, top + 24, 2, g.faint);
  official.forEach((m, mi) => {
    const y = top + 44 + mi * rowH;
    text(cv, m.name.toUpperCase(), 12, y + 18, 2, g.text);
    for (const S of SIZES) {
      drawMark(cv, m.id, colX[S], y + (48 - S) / 2, S, g.text);
      plot(planes[m.id][S].chrome, S, colX[S] + S + 10, y + (48 - S) / 2, hex(m.tint ?? g.text));
    }
    const { app, chrome } = planes[m.id][48];
    for (let yy = 0; yy < 48; yy++) for (let xx = 0; xx < 48; xx++) {
      const d = Math.abs(app[yy * 48 + xx] - chrome[yy * 48 + xx]);
      cv.paint(diffX + xx, y + yy, diffX + xx + 1, y + yy + 1, [225, 29, 72], d, () => true);
    }
    cv.paint(diffX - 1, y - 1, diffX + 49, y, hex(g.faint), 0.5, () => true);
    cv.paint(diffX - 1, y + 48, diffX + 49, y + 49, hex(g.faint), 0.5, () => true);
  });
});
fs.mkdirSync(outDir, { recursive: true });
fs.writeFileSync(path.join(outDir, 'official-comparison.png'), cv.png());

const pct = (n) => (n * 100).toFixed(2) + '%';
const table = [
  '# Official marks: the app against the vendor file',
  '',
  'Generated by `node assets/harness/verify-official.mjs`. The vendor file in `assets/harness/official/` is rendered by Chromium, the app\'s mark by the generated paths; both reduced to coverage and compared pixel by pixel. Mismatch = a pixel whose coverage differs by more than 50%.',
  '',
  '| Mark | Size | Mean difference | Mismatched pixels |',
  '| --- | --- | --- | --- |',
  ...results.map((r) => `| ${r.name} | ${r.S} px | ${pct(r.mean)} | ${pct(r.mismatch)} |`),
  '',
].join('\n');
fs.writeFileSync(path.join(outDir, 'official-diff.md'), table);
console.log(table);
const worst = results.filter((r) => r.S === 48).filter((r) => r.mismatch > 0.01 || r.mean > 0.02);
if (worst.length) { console.error(`48 px gate failed: ${worst.map((r) => r.name).join(', ')}`); process.exit(1); }
console.log('48 px gate passed');
