// Canvas2D drawing of the scene. `drawNode` paints one node (and its children) in its parent's coordinate space.
import { fontOf, lineHeightOf, wrapText } from './text.js';
import { isVisible, clips } from './scene.js';

export const PALETTES = {
  light: { bg: '#F7F9F9', dot: 'rgba(10,17,18,.10)', text: '#0A1112', faint: '#6F7A7B', accent: '#1B7B80', frame: '#FFFFFF', line: '#DDE3E3', onAccent: '#FFFFFF' },
  dark: { bg: '#090C0D', dot: 'rgba(255,255,255,.09)', text: '#F0F4F4', faint: '#6F7B7C', accent: '#85CED1', frame: '#FFFFFF', line: '#252E2F', onAccent: '#06181A' },
};
const MAX_TEXT_CHARS = 200000;

/** Decoded images by data URL. `onLoad` runs when one finishes, so the page can redraw. */
export class ImageCache {
  constructor(onLoad) { this.map = new Map(); this.onLoad = onLoad; }
  get(src) {
    let e = this.map.get(src);
    if (!e) {
      e = { img: new Image(), state: 'loading', waiters: [] };
      e.img.onload = () => { e.state = 'ready'; e.waiters.forEach((f) => f()); this.onLoad?.(); };
      e.img.onerror = () => { e.state = 'error'; e.waiters.forEach((f) => f()); this.onLoad?.(); };
      e.img.src = src;
      this.map.set(src, e);
    }
    return e;
  }
  /** Resolves once every image in `srcs` is ready or failed. */
  ready(srcs) {
    return Promise.all([...new Set(srcs)].map((s) => { const e = this.get(s); return e.state === 'loading' ? new Promise((r) => e.waiters.push(r)) : null; }));
  }
}

const textLayouts = new WeakMap();
export function textLines(ctx, n) {
  let c = textLayouts.get(n);
  if (!c) {
    ctx.font = fontOf(n.props);
    const src = typeof n.props.text === 'string' ? n.props.text : '';
    const text = src.length > MAX_TEXT_CHARS ? src.slice(0, MAX_TEXT_CHARS) + '…' : src;
    c = { lines: wrapText(text, n.props.autoW ? 0 : n.w, (s) => ctx.measureText(s).width), lh: lineHeightOf(n.props) };
    textLayouts.set(n, c);
  }
  return c;
}
/** The size a TEXT node needs (width only when `autoW`). */
export function fitText(ctx, n) {
  const { lines, lh } = textLines(ctx, n);
  ctx.font = fontOf(n.props);
  const w = n.props.autoW ? Math.max(...lines.map((l) => ctx.measureText(l).width), 1) : n.w;
  return { w: Math.ceil(w), h: Math.ceil(Math.max(1, lines.length) * lh) };
}

/** deps: { scene, images: ImageCache, view: {x0,y0,x1,y1} world rect to cull to (optional), palette, zoom } */
export function drawNode(ctx, n, deps) {
  if (!isVisible(n)) return;
  const { scene, view } = deps;
  const r = scene.rect(n.id);
  const kids = scene.children(n.id);
  const clip = clips(n);
  if (view && (clip || !kids.length) && (r.x > view.x1 || r.y > view.y1 || r.x + r.w < view.x0 || r.y + r.h < view.y0)) return;
  const p = n.props;
  ctx.save();
  ctx.translate(n.x, n.y);
  if (typeof p.opacity === 'number') ctx.globalAlpha *= Math.max(0, Math.min(1, p.opacity));
  const radius = Math.max(0, Math.min(typeof p.radius === 'number' ? p.radius : 0, n.w / 2, n.h / 2));
  const body = () => { ctx.beginPath(); if (radius > 0) ctx.roundRect(0, 0, n.w, n.h, radius); else ctx.rect(0, 0, n.w, n.h); };
  const paintBox = (defaultFill) => {
    const fill = p.fill === undefined ? defaultFill : p.fill;
    if (fill) { body(); ctx.fillStyle = fill; ctx.fill(); }
    if (p.stroke && p.strokeWidth !== 0) { body(); ctx.strokeStyle = p.stroke; ctx.lineWidth = typeof p.strokeWidth === 'number' ? p.strokeWidth : 1; ctx.stroke(); }
  };
  switch (n.type) {
    case 'FRAME': paintBox(deps.palette.frame); break;
    case 'RECT': paintBox('#C8D0D0'); break;
    case 'IMAGE': {
      const e = typeof p.src === 'string' ? deps.images.get(p.src) : null;
      if (e && e.state === 'ready') {
        body(); ctx.save(); ctx.clip();
        const iw = e.img.naturalWidth || 1, ih = e.img.naturalHeight || 1;
        if (p.fit === 'fill') ctx.drawImage(e.img, 0, 0, n.w, n.h);
        else { const s = p.fit === 'contain' ? Math.min(n.w / iw, n.h / ih) : Math.max(n.w / iw, n.h / ih); const w = iw * s, h = ih * s; ctx.drawImage(e.img, (n.w - w) / 2, (n.h - h) / 2, w, h); }
        ctx.restore();
      } else { body(); ctx.fillStyle = deps.palette.line; ctx.fill(); }
      if (p.stroke) { body(); ctx.strokeStyle = p.stroke; ctx.lineWidth = typeof p.strokeWidth === 'number' ? p.strokeWidth : 1; ctx.stroke(); }
      break;
    }
    case 'TEXT': {
      if (deps.editing === n.id) break;
      if (n.h * deps.zoom < 0.6 || (p.fontSize || 16) * deps.zoom < 1.5) { // too small to read: a faint bar
        ctx.fillStyle = deps.palette.faint; ctx.globalAlpha *= 0.4; ctx.fillRect(0, 0, n.w, Math.max(n.h, 1)); break;
      }
      const { lines, lh } = textLines(ctx, n);
      ctx.font = fontOf(p);
      ctx.fillStyle = p.color || deps.textDefault || deps.palette.text;
      ctx.textBaseline = 'top';
      ctx.textAlign = p.align === 'center' ? 'center' : p.align === 'right' ? 'right' : 'left';
      const tx = p.align === 'center' ? n.w / 2 : p.align === 'right' ? n.w : 0;
      let from = 0, to = lines.length;
      if (view && lines.length > 50) { from = Math.max(0, Math.floor((view.y0 - r.y) / lh) - 1); to = Math.min(lines.length, Math.ceil((view.y1 - r.y) / lh) + 1); }
      for (let i = from; i < to; i++) ctx.fillText(lines[i], tx, i * lh + (lh - (p.fontSize || 16)) / 2);
      break;
    }
    case 'VECTOR': {
      if (typeof p.d === 'string') {
        let path = null;
        try { path = new Path2D(p.d); } catch { /* an invalid path draws nothing */ }
        if (path) {
          if (Array.isArray(p.viewBox) && p.viewBox[0] > 0 && p.viewBox[1] > 0) ctx.scale(n.w / p.viewBox[0], n.h / p.viewBox[1]);
          if (p.fill) { ctx.fillStyle = p.fill; ctx.fill(path); }
          if (p.stroke || !p.fill) { ctx.strokeStyle = p.stroke || deps.palette.text; ctx.lineWidth = typeof p.strokeWidth === 'number' ? p.strokeWidth : 2; ctx.stroke(path); }
        }
      }
      break;
    }
    default: break; // GROUP paints nothing itself
  }
  if (kids.length) {
    if (clip) { body(); ctx.clip(); }
    const prev = deps.textDefault;
    if (n.type === 'FRAME') deps.textDefault = '#0A1112'; // frames are white by default: ink on them, whatever the theme
    for (const c of kids) drawNode(ctx, c, deps);
    deps.textDefault = prev;
  }
  ctx.restore();
}

/** The canvas background and the empty-canvas hint (screen space). */
export function drawBackground(ctx, w, h, view, palette) {
  ctx.fillStyle = palette.bg; ctx.fillRect(0, 0, w, h);
  const step = 24 * (view.z < 0.5 ? 4 : view.z < 1 ? 2 : 1) * view.z; // dot grid, thinned when zoomed out
  if (step < 8) return;
  ctx.fillStyle = palette.dot;
  const ox = ((view.x % step) + step) % step, oy = ((view.y % step) + step) % step;
  for (let x = ox; x < w; x += step) for (let y = oy; y < h; y += step) ctx.fillRect(Math.round(x) - 0.5, Math.round(y) - 0.5, 1.5, 1.5);
}
