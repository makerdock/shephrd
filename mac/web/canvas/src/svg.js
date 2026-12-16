// SVG export of a set of nodes (the host copies it to the pasteboard). Coordinates are relative to the selection's bounds.
import { fontOf, lineHeightOf, wrapText } from './text.js';
import { isVisible, clips } from './scene.js';

export const esc = (s) => String(s).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');
const ok = (s) => (typeof s === 'string' && /^[#\w(),.%\s/-]+$/.test(s) ? s : null); // a plain CSS colour, nothing that can break out of the attribute

/** `measureFor(font)` returns a width function for a CSS font string. Returns { svg, w, h } or null for an empty set. */
export function exportSvg(scene, ids, measureFor) {
  const order = new Map(scene.list.map((n, i) => [n.id, i]));
  const tops = scene.topLevel(ids).filter((id) => isVisible(scene.get(id))).sort((a, b) => order.get(a) - order.get(b));
  const b = scene.bounds(tops);
  if (!b) return null;
  const w = Math.max(1, Math.ceil(b.w)), h = Math.max(1, Math.ceil(b.h));
  let clipN = 0;
  const defs = [];
  const node = (n, ox, oy) => {
    if (!isVisible(n)) return '';
    const p = n.props, x = n.x - 0, y = n.y - 0;
    const op = typeof p.opacity === 'number' && p.opacity < 1 ? ` opacity="${Math.max(0, p.opacity)}"` : '';
    const rx = typeof p.radius === 'number' && p.radius > 0 ? ` rx="${Math.min(p.radius, n.w / 2, n.h / 2)}"` : '';
    const paint = (fillDefault) => {
      const f = p.fill === undefined ? fillDefault : p.fill;
      const fill = f && ok(f) ? ` fill="${esc(f)}"` : ' fill="none"';
      const st = p.stroke && ok(p.stroke) ? ` stroke="${esc(p.stroke)}" stroke-width="${typeof p.strokeWidth === 'number' ? p.strokeWidth : 1}"` : '';
      return fill + st;
    };
    let self = '';
    if (n.type === 'FRAME' || n.type === 'RECT') self = `<rect width="${n.w}" height="${n.h}"${rx}${paint(n.type === 'FRAME' ? '#FFFFFF' : '#C8D0D0')}/>`;
    else if (n.type === 'IMAGE' && typeof p.src === 'string' && /^data:image\/(png|jpe?g|gif|webp|svg\+xml);/.test(p.src)) self = `<image href="${esc(p.src)}" width="${n.w}" height="${n.h}" preserveAspectRatio="${p.fit === 'fill' ? 'none' : p.fit === 'contain' ? 'xMidYMid meet' : 'xMidYMid slice'}"/>`;
    else if (n.type === 'TEXT') {
      const font = fontOf(p), lh = lineHeightOf(p), size = p.fontSize || 16;
      const lines = wrapText(String(p.text ?? '').slice(0, 20000), p.autoW ? 0 : n.w, measureFor(font));
      const anchor = p.align === 'center' ? 'middle' : p.align === 'right' ? 'end' : 'start';
      const tx = p.align === 'center' ? n.w / 2 : p.align === 'right' ? n.w : 0;
      self = `<text font-family="${esc(font.replace(/^\S+ \S+ /, '').replace(/"/g, "'"))}" font-size="${size}" font-weight="${p.fontWeight || 400}" fill="${esc(ok(p.color) || '#0A1112')}" text-anchor="${anchor}">` +
        lines.map((l, i) => `<tspan x="${tx}" y="${i * lh + (lh + size * 0.7) / 2}" xml:space="preserve">${esc(l)}</tspan>`).join('') + '</text>';
    } else if (n.type === 'VECTOR' && typeof p.d === 'string') {
      const sc = Array.isArray(p.viewBox) && p.viewBox[0] > 0 && p.viewBox[1] > 0 ? ` transform="scale(${n.w / p.viewBox[0]} ${n.h / p.viewBox[1]})"` : '';
      self = `<path d="${esc(p.d)}"${sc}${paint(null)}${p.stroke || p.fill ? '' : ' stroke="#0A1112" stroke-width="2"'}/>`;
    }
    const kids = scene.children(n.id).map((c) => node(c, 0, 0)).join('');
    let inner = self + kids;
    if (kids && clips(n)) {
      const id = `c${clipN++}`;
      defs.push(`<clipPath id="${id}"><rect width="${n.w}" height="${n.h}"${rx}/></clipPath>`);
      inner = self + `<g clip-path="url(#${id})">${kids}</g>`;
    }
    return `<g transform="translate(${x} ${y})"${op}>${inner}</g>`;
  };
  const body = tops.map((id) => {
    const n = scene.get(id);
    const pr = n.parentId === null ? { x: 0, y: 0 } : scene.rect(n.parentId);
    return `<g transform="translate(${pr.x - b.x} ${pr.y - b.y})">${node(n)}</g>`;
  }).join('');
  const svg = `<svg xmlns="http://www.w3.org/2000/svg" width="${w}" height="${h}" viewBox="0 0 ${w} ${h}">${defs.length ? `<defs>${defs.join('')}</defs>` : ''}${body}</svg>`;
  return { svg, w, h };
}
