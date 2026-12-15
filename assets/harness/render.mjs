#!/usr/bin/env node
// The harness marks from one source, assets/harness/marks.json: writes the SVG masters assets/harness/<id>.svg, the
// generated mac/Sources/Shephrd/Views/Components/HarnessMarkData.swift (what the Mac and iPhone draw) and PNG sheets of
// every mark on light and dark grounds, at list size and large.
//
//   node assets/harness/render.mjs [out.png]      (default: docs/screens/harness-marks/harness-marks.png)
//   node assets/harness/render.mjs --check        (exit 1 if the SVGs or the Swift file differ from marks.json)
//
// No dependencies: it rasterizes the marks itself (4×4 supersampling) and writes the PNG with node:zlib. Official marks
// are the vendors' path data, verbatim in marks.json, scaled into the 16-unit tile; they are never redrawn.
import fs from 'node:fs';
import path from 'node:path';
import zlib from 'node:zlib';
import crypto from 'node:crypto';
import { fileURLToPath } from 'node:url';
import { parsePath, transform, toD, flatten, insideNonZero } from './svgpath.mjs';

const here = path.dirname(fileURLToPath(import.meta.url));

const r2 = (n) => Math.round(n * 1000) / 1000;

const data = JSON.parse(fs.readFileSync(path.join(here, 'marks.json'), 'utf8'));
export const TILE_RADIUS = data.tileRadius;

/** Bounding box of absolute commands (control points included only through the flattened curve). */
function bbox(cmds) {
  let x0 = Infinity, y0 = Infinity, x1 = -Infinity, y1 = -Infinity;
  for (const poly of flatten(cmds, 24)) for (const [x, y] of poly) { x0 = Math.min(x0, x); y0 = Math.min(y0, y); x1 = Math.max(x1, x); y1 = Math.max(y1, y); }
  return [x0, y0, x1, y1];
}

/**
 * The affine map from an official mark's own coordinates into the 16-unit tile: uniform scale so the glyph's bounding box
 * is `fit.size` on its longer side, centred on the tile plus the recorded optical offset (`fit.dx/dy`). Only scale and
 * translate: the vendor's geometry is never redrawn.
 */
export function fitOf(m) {
  const o = m.official;
  const all = o.layers.flatMap((l) => transform(parsePath(l.d), 1, ...(l.offset ?? [0, 0])));
  const [x0, y0, x1, y1] = bbox(all);
  const s = o.fit.size / Math.max(x1 - x0, y1 - y0);
  return { s, tx: 8 + o.fit.dx - ((x0 + x1) / 2) * s, ty: 8 + o.fit.dy - ((y0 + y1) / 2) * s };
}

/**
 * Each mark, from marks.json (the one source): `tint` (null = follows the text colour), and either `layers`, an official
 * mark's filled shapes (absolute M/L/C/Z in the 16-unit tile, each with an opacity), or a stroked Shephrd glyph (`keptCurrent`,
 * the neutral prompt, which is not a vendor) as `cmds` of `width`. The tile behind is a rounded square (radius 4.48), the tint at 16% fill
 * and 38% border.
 */
export const MARKS = Object.fromEntries(
  Object.entries(data.marks).map(([id, m]) => {
    if (m.official) {
      const f = fitOf(m);
      const layers = m.official.layers.map((l) => {
        const [ox, oy] = l.offset ?? [0, 0];
        const cmds = transform(parsePath(l.d), f.s, f.tx + ox * f.s, f.ty + oy * f.s);
        return { cmds, opacity: l.opacity, src: l };
      });
      return [id, { id, name: m.name, tint: m.tint, kind: 'fill', layers, fit: f, official: m.official }];
    }
    const cmds = m.polylines.flatMap((p) => p.map(([x, y], i) => [i ? 'L' : 'M', x, y]));
    return [id, { id, name: m.name, tint: m.tint, kind: 'stroke', width: m.width, cmds, keptCurrent: m.keptCurrent }];
  }),
);

// ---- SVG masters ------------------------------------------------------------------------------------------------

function svg(id) {
  const m = MARKS[id];
  const tint = m.tint ?? 'currentColor';
  const glyph = m.kind === 'fill'
    ? m.layers.map((l) => `<path d="${toD(l.cmds)}" fill="${tint}"${l.opacity < 1 ? ` fill-opacity="${l.opacity}"` : ''}/>`).join('\n  ')
    : `<path d="${toD(m.cmds)}" fill="none" stroke="${tint}" stroke-width="${m.width}" stroke-linecap="round" stroke-linejoin="round"/>`;
  return `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 16 16" width="16" height="16" role="img" aria-label="${m.name}">
  <title>${m.name}</title>
  <rect x="0.3" y="0.3" width="15.4" height="15.4" rx="${r2(TILE_RADIUS - 0.3)}" fill="${tint}" fill-opacity="0.16" stroke="${tint}" stroke-opacity="0.38" stroke-width="0.6"/>
  ${glyph}
</svg>
`;
}

// ---- The vendor files -------------------------------------------------------------------------------------------

/** What `marks.json` claims about each official mark, checked against the vendor's file kept in `official/`: its sha256, and every layer's `d` (verbatim) found in it. */
export function officialProblems() {
  const bad = [];
  for (const [id, m] of Object.entries(data.marks)) {
    if (!m.official) { if (!m.keptCurrent?.reason) bad.push(`${id}: no official asset and no keptCurrent reason`); continue; }
    const o = m.official;
    for (const k of ['source', 'sha256', 'license', 'file']) if (!o[k]) bad.push(`${id}: missing ${k}`);
    if (!/^https:\/\//.test(o.source ?? '')) bad.push(`${id}: source is not an https URL`);
    const f = path.join(here, 'official', o.file);
    if (!fs.existsSync(f)) { bad.push(`${id}: ${o.file} missing`); continue; }
    const raw = fs.readFileSync(f);
    if (crypto.createHash('sha256').update(raw).digest('hex') !== o.sha256) bad.push(`${id}: ${o.file} does not match its sha256`);
    const text = raw.toString('utf8');
    if (/<script|<foreignObject|<image|\son[a-z]+=|href=|url\(\s*['"]?https?:|@import/i.test(text)) bad.push(`${id}: ${o.file} has a script, handler or external reference`);
    for (const l of o.layers) if (!text.includes(`d="${l.d}"`)) bad.push(`${id}: a layer's d is not in ${o.file} verbatim`);
  }
  return bad;
}

// ---- Generated Swift --------------------------------------------------------------------------------------------

const SWIFT_OUT = path.join(here, '..', '..', 'mac', 'Sources', 'Shephrd', 'Views', 'Components', 'HarnessMarkData.swift');

function swift() {
  const rows = Object.values(MARKS).map((m) => {
    const tint = m.tint ? `0x${m.tint.slice(1).toUpperCase()}` : 'nil';
    const layers = m.kind === 'fill' ? m.layers.map((l) => `Layer(opacity: ${l.opacity}, d: "${toD(l.cmds)}")`) : [`Layer(opacity: 1, d: "${toD(m.cmds)}")`];
    return `        "${m.id}": Mark(name: "${m.name}", tint: ${tint}, fill: ${m.kind === 'fill'}, width: ${m.width ?? 0}, layers: [${layers.join(', ')}]),`;
  });
  return `// GENERATED by assets/harness/render.mjs from assets/harness/marks.json. Do not edit; run \`node assets/harness/render.mjs\`.
// Each \`d\` is absolute M/L/C/Z in the 16-unit tile (an official mark's own path, scaled and centred into it, never redrawn).

enum HarnessMarkData {
    struct Layer {
        /// 1 for the mark itself; less for a secondary shape of a vendor's mark (OpenCode's inner block).
        var opacity: Double
        var d: String
    }

    struct Mark {
        var name: String
        /// 0xRRGGBB, or nil to follow the text colour (Codex).
        var tint: UInt32?
        /// An official mark is filled; Shephrd's own glyph (the neutral prompt) are strokes of \`width\`.
        var fill: Bool
        var width: Double
        var layers: [Layer]
    }

    static let marks: [String: Mark] = [
${rows.join('\n')}
    ]
}
`;
}

// ---- Rasterizer ---------------------------------------------------------------------------------------------------

const hex = (h) => [parseInt(h.slice(1, 3), 16), parseInt(h.slice(3, 5), 16), parseInt(h.slice(5, 7), 16)];

export class Canvas {
  constructor(w, h, bg) {
    this.w = w;
    this.h = h;
    this.px = new Float64Array(w * h * 3);
    for (let i = 0; i < w * h; i++) this.px.set(hex(bg), i * 3);
  }
  /** Blend `rgb` at `alpha` × coverage(x, y) over every pixel in the box. `cover(x, y)` takes artboard-free pixel coords. */
  paint(x0, y0, x1, y1, rgb, alpha, cover) {
    const S = 4;
    for (let y = Math.max(0, Math.floor(y0)); y < Math.min(this.h, Math.ceil(y1)); y++) {
      for (let x = Math.max(0, Math.floor(x0)); x < Math.min(this.w, Math.ceil(x1)); x++) {
        let n = 0;
        for (let sy = 0; sy < S; sy++) for (let sx = 0; sx < S; sx++) if (cover(x + (sx + 0.5) / S, y + (sy + 0.5) / S)) n++;
        if (!n) continue;
        const a = (alpha * n) / (S * S);
        const i = (y * this.w + x) * 3;
        for (let c = 0; c < 3; c++) this.px[i + c] = this.px[i + c] * (1 - a) + rgb[c] * a;
      }
    }
  }
  png() {
    const raw = Buffer.alloc((this.w * 3 + 1) * this.h);
    for (let y = 0; y < this.h; y++) {
      raw[y * (this.w * 3 + 1)] = 0;
      for (let x = 0; x < this.w * 3; x++) raw[y * (this.w * 3 + 1) + 1 + x] = Math.round(this.px[y * this.w * 3 + x]);
    }
    const crcTable = Array.from({ length: 256 }, (_, n) => {
      let c = n;
      for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
      return c >>> 0;
    });
    const crc = (buf) => {
      let c = 0xffffffff;
      for (const b of buf) c = crcTable[(c ^ b) & 0xff] ^ (c >>> 8);
      return (c ^ 0xffffffff) >>> 0;
    };
    const chunk = (type, data) => {
      const len = Buffer.alloc(4);
      len.writeUInt32BE(data.length);
      const td = Buffer.concat([Buffer.from(type), data]);
      const c = Buffer.alloc(4);
      c.writeUInt32BE(crc(td));
      return Buffer.concat([len, td, c]);
    };
    const ihdr = Buffer.alloc(13);
    ihdr.writeUInt32BE(this.w, 0);
    ihdr.writeUInt32BE(this.h, 4);
    ihdr[8] = 8;
    ihdr[9] = 2;
    return Buffer.concat([Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]), chunk('IHDR', ihdr), chunk('IDAT', zlib.deflateSync(raw)), chunk('IEND', Buffer.alloc(0))]);
  }
}

function segDist(px, py, [ax, ay], [bx, by]) {
  const dx = bx - ax, dy = by - ay;
  const t = Math.max(0, Math.min(1, ((px - ax) * dx + (py - ay) * dy) / (dx * dx + dy * dy || 1)));
  return Math.hypot(px - (ax + t * dx), py - (ay + t * dy));
}

function inRoundRect(x, y, x0, y0, w, h, r) {
  const cx = Math.max(x0 + r, Math.min(x0 + w - r, x)), cy = Math.max(y0 + r, Math.min(y0 + h - r, y));
  return x >= x0 && x <= x0 + w && y >= y0 && y <= y0 + h && Math.hypot(x - cx, y - cy) <= r;
}

/** One mark, `size` px square, top-left at (ox, oy). `text` is the ground's text colour (Codex's tint). */
export function drawMark(cv, id, ox, oy, size, text) {
  const m = MARKS[id];
  const rgb = hex(m.tint ?? text);
  const k = size / 16;
  const R = TILE_RADIUS * k;
  const bw = Math.max(0.5, size / 26);
  cv.paint(ox, oy, ox + size, oy + size, rgb, 0.16, (x, y) => inRoundRect(x, y, ox, oy, size, size, R));
  cv.paint(ox, oy, ox + size, oy + size, rgb, 0.38, (x, y) => inRoundRect(x, y, ox, oy, size, size, R) && !inRoundRect(x, y, ox + bw, oy + bw, size - 2 * bw, size - 2 * bw, Math.max(0, R - bw)));
  if (m.kind === 'fill') {
    for (const l of m.layers) {
      const polys = flatten(l.cmds).map((p) => p.map(([x, y]) => [ox + x * k, oy + y * k]));
      cv.paint(ox, oy, ox + size, oy + size, rgb, l.opacity, (x, y) => insideNonZero(polys, x, y));
    }
    return;
  }
  const polys = flatten(m.cmds).map((p) => p.map(([x, y]) => [ox + x * k, oy + y * k]));
  const segs = polys.flatMap((p) => p.slice(1).map((q, i) => [p[i], q]));
  const half = (m.width * k) / 2;
  cv.paint(ox, oy, ox + size, oy + size, rgb, 1, (x, y) => segs.some(([a, b]) => segDist(x, y, a, b) <= half));
}

// A 5×7 bitmap font for the sheet's labels (uppercase only).
export const FONT = {
  F: '11111100001000011110100001000010000', A: '01110100011000111111100011000110001', B: '11110100011000111110100011000111110', C: '01110100011000010000100001000101110',
  D: '11110100011000110001100011000111110', E: '11111100001000011110100001000011111', G: '01110100011000010111100011000101111',
  H: '10001100011000111111100011000110001', I: '01110001000010000100001000010001110', K: '10001100101010011000101001001010001',
  L: '10000100001000010000100001000011111', M: '10001110111010110001100011000110001', N: '10001110011010110011100011000110001',
  O: '01110100011000110001100011000101110', P: '11110100011000111110100001000010000', R: '11110100011000111110101001001010001',
  S: '01111100001000001110000010000111110', T: '11111001000010000100001000010000100', U: '10001100011000110001100011000101110',
  V: '10001100011000110001100010101000100', W: '10001100011000110101101011101110001', X: '10001100010101000100010101000110001',
  Y: '10001100010101000100001000010000100', Z: '11111000010001000100010001000011111', '1': '00100011000010000100001000010001110',
  '2': '01110100010000100010001000100011111', '3': '11110000010000101110000010000111110', '4': '00010001100101010010111110001000010',
  '6': '01110100001000011110100011000101110', '8': '01110100011000101110100011000101110', ' ': '00000000000000000000000000000000000',
  '-': '00000000000000011111000000000000000', '.': '00000000000000000000000000110001100', '/': '00001000010001000100010001000010000',
  '×': '00000100010101000100010101000100000',
  '0': '01110100011001110101110011000101110', '5': '11111100001111000001000011000101110', '7': '11111000010001000100010000100001000',
  '9': '01110100011000101111000010000101110', ':': '00000011000110000000011000110000000', '=': '00000000001111100000111110000000000',
  '_': '00000000000000000000000000000011111', '+': '00000001000010011111001000010000000',
};

export function text(cv, s, x, y, scale, color) {
  const rgb = hex(color);
  let cx = x;
  for (const ch of s.toUpperCase()) {
    const g = FONT[ch] ?? FONT[' '];
    for (let r = 0; r < 7; r++) for (let c = 0; c < 5; c++) if (g[r * 5 + c] === '1') cv.paint(cx + c * scale, y + r * scale, cx + (c + 1) * scale, y + (r + 1) * scale, rgb, 1, () => true);
    cx += 6 * scale;
  }
}

function sheet() {
  const ids = Object.keys(MARKS);
  const col = 190, left = 200, W = left + ids.length * col + 30;
  const grounds = [
    { name: 'LIGHT', bg: '#FFFFFF', text: '#1F2328', faint: '#6E7781' },
    { name: 'DARK', bg: '#17191C', text: '#E6E8EB', faint: '#8B929B' },
  ];
  const band = 250, H = grounds.length * band;
  const cv = new Canvas(W, H, '#FFFFFF');
  grounds.forEach((g, gi) => {
    const top = gi * band;
    cv.paint(0, top, W, top + band, hex(g.bg), 1, () => true);
    text(cv, g.name, 20, top + 22, 3, g.faint);
    text(cv, '64 PX', 20, top + 92, 2, g.faint);
    text(cv, '13 PT ×2', 20, top + 178, 2, g.faint);
    text(cv, '12 PT ×2', 20, top + 214, 2, g.faint);
    ids.forEach((id, i) => {
      const x = left + i * col;
      const label = MARKS[id].name.toUpperCase();
      text(cv, label, x + (64 - label.length * 12) / 2 + 0, top + 22, 2, g.text);
      drawMark(cv, id, x, top + 50, 64, g.text);
      drawMark(cv, id, x + 19, top + 160, 26, g.text);
      drawMark(cv, id, x + 20, top + 202, 24, g.text);
    });
  });
  return cv;
}

/** A list row as the Mac's tab strip and the phone's Session list draw it: name, mark, ☁︎ (here drawn as text "CLOUD"). */
function rows() {
  const items = [
    ['FIX DECODE', 'claude', false],
    ['SHARE LINKS', 'codex', false],
    ['INSTABOX SETUP', 'devin', true],
    ['DOCS SWEEP', 'opencode', false],
    ['WORKSPACE AGENT', 'eve', false],
    ['STARTING TAB', 'unknown', false],
  ];
  const W = 620, rowH = 56, H = items.length * rowH + 20;
  const cv = new Canvas(W, H, '#17191C');
  items.forEach(([name, id, cloud], i) => {
    const y = 10 + i * rowH;
    cv.paint(12, y + 4, W - 12, y + rowH - 4, hex('#22252A'), 1, (x, yy) => inRoundRect(x, yy, 12, y + 4, W - 24, rowH - 8, 10));
    cv.paint(30, y + 21, 44, y + 35, hex(i === 2 ? '#E2A03F' : '#3FB950'), 1, (x, yy) => Math.hypot(x - 37, yy - (y + 28)) <= 6);
    text(cv, name, 60, y + 18, 3, '#E6E8EB');
    const after = 60 + name.length * 18 + 10;
    drawMark(cv, id, after, y + 15, 26, '#E6E8EB');
    if (cloud) text(cv, 'CLOUD', after + 38, y + 21, 2, '#8B929B');
    text(cv, MARKS[id].name.toUpperCase(), W - 30 - MARKS[id].name.length * 12, y + 21, 2, '#8B929B');
  });
  return cv;
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const out = process.argv.slice(2).find((a) => !a.startsWith('--')) ?? path.join(here, '..', '..', 'docs', 'screens', 'harness-marks', 'harness-marks.png');
  fs.mkdirSync(path.dirname(out), { recursive: true });
  if (process.argv.includes('--check')) {
    const stale = Object.keys(MARKS).filter((id) => fs.readFileSync(path.join(here, `${id}.svg`), 'utf8') !== svg(id));
    if (fs.readFileSync(SWIFT_OUT, 'utf8') !== swift()) stale.push('HarnessMarkData.swift');
    stale.push(...officialProblems());
    if (stale.length) { console.error(`stale (run node assets/harness/render.mjs): ${stale.join(', ')}`); process.exit(1); }
    console.log('harness marks are up to date');
    process.exit(0);
  }
  for (const id of Object.keys(MARKS)) fs.writeFileSync(path.join(here, `${id}.svg`), svg(id));
  fs.writeFileSync(SWIFT_OUT, swift());
  fs.writeFileSync(out, sheet().png());
  const rowsOut = out.replace(/\.png$/, '-rows.png');
  fs.writeFileSync(rowsOut, rows().png());
  console.log(`wrote ${Object.keys(MARKS).length} SVGs to ${here}, ${out} and ${rowsOut}`);
}
