#!/usr/bin/env node
// The harness marks (mac/Sources/Shephrd/Views/Components/HarnessMark.swift) from one definition: writes the SVG masters
// assets/harness/<id>.svg and a PNG sheet of every mark on light and dark grounds, at list size and large.
//
//   node assets/harness/render.mjs [out.png]      (default: docs/screens/harness-marks/harness-marks.png)
//
// No dependencies: it rasterizes the strokes itself (4×4 supersampling) and writes the PNG with node:zlib, so it runs
// anywhere Node does. Change a glyph here and in HarnessMark.swift (`HarnessGlyph`) together: same 16-unit artboard,
// same polylines, same stroke widths, same tints.
import fs from 'node:fs';
import path from 'node:path';
import zlib from 'node:zlib';
import { fileURLToPath } from 'node:url';

const here = path.dirname(fileURLToPath(import.meta.url));

/** Points along a circle, screen coordinates (y down): degrees grow clockwise on screen. */
function arc(cx, cy, r, a0, a1, steps = 28) {
  const out = [];
  for (let i = 0; i <= steps; i++) {
    const a = ((a0 + ((a1 - a0) * i) / steps) * Math.PI) / 180;
    out.push([cx + r * Math.cos(a), cy + r * Math.sin(a)]);
  }
  return out;
}

const r2 = (n) => Math.round(n * 1000) / 1000;

/**
 * Each mark: `tint` (null = follows the text colour) and `paths`, a list of polylines on a 16×16 artboard, stroked at
 * `width` with round caps and joins. The tile behind is a rounded square (radius 4.48), the tint at 16% fill and 38%
 * border.
 */
export const MARKS = {
  claude: {
    name: 'Claude Code',
    tint: '#D97757',
    width: 1.84,
    // A spark: three strokes through the centre (six rays).
    paths: [90, 30, -30].map((d) => {
      const a = (d * Math.PI) / 180;
      const dx = Math.cos(a) * 4.6, dy = Math.sin(a) * 4.6;
      return [[8 - dx, 8 - dy], [8 + dx, 8 + dy]];
    }),
  },
  codex: {
    name: 'Codex',
    tint: null,
    width: 1.7,
    // C: a circle open on the right.
    paths: [arc(8, 8, 4, -40, -320)],
  },
  devin: {
    name: 'Devin',
    tint: '#2E9E8F',
    width: 1.6,
    // D: a stem, then a half circle.
    paths: [[[5.5, 12], [5.5, 4], [8, 4], ...arc(8, 8, 4, -90, 90).slice(1), [5.5, 12]]],
  },
  opencode: {
    name: 'OpenCode',
    tint: '#5B6CD9',
    width: 1.4,
    // </>
    paths: [
      [[5.2, 5], [2.8, 8], [5.2, 11]],
      [[10.8, 5], [13.2, 8], [10.8, 11]],
      [[9, 4.5], [7, 11.5]],
    ],
  },
  eve: {
    name: 'eve',
    tint: '#9B6BDF',
    width: 1,
    fill: true,
    // ▲: a solid up-pointing triangle, nudged 0.2 down to sit optically centred (a triangle's weight is in its base).
    paths: [[[8, 4.7], [11.5, 11.7], [4.5, 11.7], [8, 4.7]]],
  },
  unknown: {
    name: 'Unknown harness',
    tint: '#8A8F98',
    width: 1.6,
    // >_ : a neutral prompt, for an unknown or unlisted harness. Never a guessed logo.
    paths: [
      [[4.5, 4.5], [8, 8], [4.5, 11.5]],
      [[9, 11.5], [12, 11.5]],
    ],
  },
};

export const TILE_RADIUS = 4.48;

// ---- SVG masters ------------------------------------------------------------------------------------------------

function svg(id) {
  const m = MARKS[id];
  const tint = m.tint ?? 'currentColor';
  const d = m.paths.map((p) => `M${p.map(([x, y]) => `${r2(x)} ${r2(y)}`).join(' L')}`).join(' ');
  return `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 16 16" width="16" height="16" role="img" aria-label="${m.name}">
  <title>${m.name}</title>
  <rect x="0.3" y="0.3" width="15.4" height="15.4" rx="${r2(TILE_RADIUS - 0.3)}" fill="${tint}" fill-opacity="0.16" stroke="${tint}" stroke-opacity="0.38" stroke-width="0.6"/>
  <path d="${d}" fill="${m.fill ? tint : 'none'}" stroke="${tint}" stroke-width="${m.width}" stroke-linecap="round" stroke-linejoin="round"/>
</svg>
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
  const segs = m.paths.flatMap((p) => p.slice(1).map((q, i) => [[ox + p[i][0] * k, oy + p[i][1] * k], [ox + q[0] * k, oy + q[1] * k]]));
  const half = (m.width * k) / 2;
  const inPoly = (x, y, poly) => {
    let c = false;
    for (let i = 0, j = poly.length - 1; i < poly.length; j = i++) {
      const [xi, yi] = poly[i], [xj, yj] = poly[j];
      if (yi > y !== yj > y && x < ((xj - xi) * (y - yi)) / (yj - yi) + xi) c = !c;
    }
    return c;
  };
  const polys = m.fill ? m.paths.map((p) => p.map(([x, y]) => [ox + x * k, oy + y * k])) : [];
  cv.paint(ox, oy, ox + size, oy + size, rgb, 1, (x, y) => segs.some(([a, b]) => segDist(x, y, a, b) <= half) || polys.some((p) => inPoly(x, y, p)));
}

// A 5×7 bitmap font for the sheet's labels (uppercase only).
export const FONT = {
  A: '01110100011000111111100011000110001', B: '11110100011000111110100011000111110', C: '01110100011000010000100001000101110',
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
  const out = process.argv[2] ?? path.join(here, '..', '..', 'docs', 'screens', 'harness-marks', 'harness-marks.png');
  fs.mkdirSync(path.dirname(out), { recursive: true });
  for (const id of Object.keys(MARKS)) fs.writeFileSync(path.join(here, `${id}.svg`), svg(id));
  fs.writeFileSync(out, sheet().png());
  const rowsOut = out.replace(/\.png$/, '-rows.png');
  fs.writeFileSync(rowsOut, rows().png());
  console.log(`wrote ${Object.keys(MARKS).length} SVGs to ${here}, ${out} and ${rowsOut}`);
}
