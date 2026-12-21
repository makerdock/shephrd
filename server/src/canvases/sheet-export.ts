import type { Canvas, CanvasNode, SheetExport, SheetExportStats } from '@shephrd/shared';
import { SHEET_IMPORT_MAX_NODES } from '@shephrd/shared';

/**
 * Export a canvas as HTML that Sheet (github.com/DeepanshuMishraa/sheet, MIT) imports. The format is Sheet's HTML import,
 * `apps/native/crates/sheet-model/src/html.rs` (`Document::import_html`): markup + inline `style` become nodes; top-level
 * elements are placed by Sheet in free space; `data-name` names a layer; `<img src="data:…">` and inline `<svg>` are
 * kept; scripts and handlers are dropped; at most 5,000 nodes per import. docs/workflows.md "Import from Figma or HTML".
 *
 * Choices (simplest that works):
 * - Every node is an absolutely positioned `<div>` (its x/y are parent-relative, like CSS `left`/`top`). Auto-layout is
 *   not applied (the scene never applied it either). A top-level node is `position:relative`; Sheet places it itself, so
 *   the distance between top-level nodes is lost.
 * - Read-only Figma nodes (`props.figma`) keep `data-shephrd-readonly="true"`, `data-figma-id` and `data-figma-type`:
 *   Sheet has no read-only layers, so the mark is the only distinction that survives. The Sheet file is a copy.
 * - Annotations (`props.local`, the user's notes over Figma nodes) stay as layers named `Annotation: …`, marked
 *   `data-shephrd-annotation="true"`. Sheet comments have no HTML form, and a layer is easy to delete.
 * - Nothing from a node reaches the markup unchecked: text and attributes are escaped, colours and path data must match
 *   strict patterns, numbers are clamped, images are stored bytes (png/jpg/gif/webp by hash) as data: URIs.
 */

export interface SheetExportOpts {
  /** The stored image for a hash (`ext` png/jpg/gif/webp), or null. */
  asset?: (hash: string) => { bytes: Buffer; ext: string } | null;
  maxNodes?: number;
  /** Total bytes of embedded images. */
  maxImageBytes?: number;
}

const num = (v: unknown, d: number, lo = -1e7, hi = 1e7) => (typeof v === 'number' && Number.isFinite(v) ? Math.min(hi, Math.max(lo, v)) : d);
const r2 = (n: number) => Math.round(n * 100) / 100;
const COLOR = /^(?:#[0-9a-fA-F]{3,8}|[a-zA-Z]{3,24}|rgba?\(\s*[\d.]+%?\s*(?:,\s*[\d.]+%?\s*){2,3}\))$/;
const color = (v: unknown): string | null => (typeof v === 'string' && COLOR.test(v) ? v : null);
const PATH_D = /^[MmLlHhVvCcSsQqTtAaZz0-9eE.,\s+-]*$/;
const MIME: Record<string, string> = { png: 'image/png', jpg: 'image/jpeg', gif: 'image/gif', webp: 'image/webp' };
/** Text/attribute escape after dropping control and bidi characters. */
const esc = (s: string) =>
  s
    .replace(/[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f-\u009f\u2028-\u202e\u2066-\u2069]/g, '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');

export const sheetFileName = (name: string) => `${name.replace(/[^\p{L}\p{N} _.-]+/gu, '').replace(/^[.\s]+/, '').trim().replace(/\s+/g, ' ').slice(0, 80) || 'canvas'}.html`;

const emptyStats = (): SheetExportStats => ({ frames: 0, groups: 0, rects: 0, text: 0, images: 0, vectors: 0, readOnly: 0, annotations: 0, missingImages: 0 });

export function exportSheetHtml(canvas: Canvas, opts: SheetExportOpts = {}): SheetExport {
  const maxNodes = Math.min(opts.maxNodes ?? SHEET_IMPORT_MAX_NODES, SHEET_IMPORT_MAX_NODES);
  let imageBudget = opts.maxImageBytes ?? 20 * 1024 * 1024;
  const stats = emptyStats();
  const warnings: string[] = [];
  const nodes = canvas.scene.nodes;
  const kids = new Map<string | null, CanvasNode[]>();
  const ids = new Set(nodes.map((n) => n.id));
  for (const n of nodes) {
    const key = n.parentId && ids.has(n.parentId) ? n.parentId : null;
    kids.set(key, [...(kids.get(key) ?? []), n]);
  }
  let count = 0;
  let capped = false;
  let approx = 0;

  const draw = (n: CanvasNode, top: boolean): string => {
    if (count >= maxNodes) {
      capped = true;
      return '';
    }
    count++;
    const p = n.props ?? {};
    const annotation = p.local === true;
    const figma = p.figma === true;
    if (annotation) stats.annotations++;
    else if (figma) stats.readOnly++;
    const name = annotation ? `Annotation: ${typeof p.text === 'string' && p.text ? p.text : n.name}` : n.name;
    const attrs = [`data-name="${esc(name.slice(0, 200))}"`];
    if (annotation) attrs.push('data-shephrd-annotation="true"');
    if (figma && !annotation) {
      attrs.push('data-shephrd-readonly="true"');
      if (typeof p.figmaId === 'string') attrs.push(`data-figma-id="${esc(p.figmaId.slice(0, 64))}"`);
      if (typeof p.figmaType === 'string') attrs.push(`data-figma-type="${esc(p.figmaType.slice(0, 40))}"`);
    }
    const w = r2(Math.max(0, num(n.w, 0))),
      h = r2(Math.max(0, num(n.h, 0)));
    const pos = top ? 'position:relative' : `position:absolute;left:${r2(num(n.x, 0))}px;top:${r2(num(n.y, 0))}px`;
    const op = num(p.opacity, 1, 0, 1);
    const base = [pos, `width:${w}px`, `height:${h}px`, 'box-sizing:border-box', ...(op < 1 ? [`opacity:${r2(op)}`] : [])];
    const fill = color(p.fill);
    const stroke = color(p.stroke);
    const sw = r2(num(p.strokeWidth, stroke ? 1 : 0, 0, 1000));
    if (typeof p.fill === 'string' && !fill) approx++;
    const box = (extra: string[] = []) => [...base, ...(fill ? [`background:${fill}`] : []), ...(stroke && sw ? [`border:${sw}px solid ${stroke}`] : []), ...extra];
    const rx = r2(num(p.cornerRadius ?? p.radius, 0, 0, 1e5));
    const tag = (style: string[], inner = '') => `<div ${attrs.join(' ')} style="${style.join(';')}">${inner}</div>`;
    const children = () => (kids.get(n.id) ?? []).map((c) => draw(c, false)).join('');

    switch (n.type) {
      case 'FRAME':
        stats.frames++;
        return tag(box([...(rx ? [`border-radius:${rx}px`] : []), ...(p.fill === undefined ? ['background:#ffffff'] : []), 'overflow:hidden']), children());
      case 'GROUP':
        stats.groups++;
        return tag(base, children());
      case 'RECT':
        stats.rects++;
        return tag(box(rx ? [`border-radius:${rx}px`] : []), children());
      case 'TEXT': {
        stats.text++;
        const text = (typeof p.text === 'string' ? p.text : n.name).slice(0, 5000);
        const size = r2(num(p.fontSize, 14, 1, 1000));
        const align = p.align === 'center' || p.align === 'right' ? p.align : 'left';
        const st = [...base, `font-size:${size}px`, `font-weight:${num(p.fontWeight, 400, 100, 900)}`, `color:${color(p.fill) ?? '#000000'}`, `text-align:${align}`, 'white-space:pre-wrap', 'line-height:1.25'];
        return tag(st, esc(text));
      }
      case 'IMAGE': {
        stats.images++;
        const hash = typeof p.assetHash === 'string' ? p.assetHash : '';
        const img = hash ? opts.asset?.(hash) : null;
        const mime = img ? MIME[img.ext] : undefined;
        if (img && mime && img.bytes.length <= imageBudget) {
          imageBudget -= img.bytes.length;
          return `<img ${attrs.join(' ')} style="${[...base, 'object-fit:fill', 'display:block'].join(';')}" src="data:${mime};base64,${img.bytes.toString('base64')}">`;
        }
        stats.missingImages++;
        return tag([...base, 'background:#e8e8e8', 'border:1px dashed #999999']);
      }
      case 'VECTOR': {
        stats.vectors++;
        const d = typeof p.d === 'string' && p.d.length <= 20_000 && PATH_D.test(p.d) ? p.d : null;
        if (!d) return tag([...base, 'border:1px dashed #999999']);
        return `<svg ${attrs.join(' ')} style="${base.join(';')}" width="${w}" height="${h}" viewBox="0 0 ${w || 1} ${h || 1}"><path d="${d}" fill="${fill ?? 'none'}" stroke="${stroke ?? 'none'}" stroke-width="${sw}"/></svg>`;
      }
      default:
        return '';
    }
  };

  const body = (kids.get(null) ?? []).map((n) => draw(n, true)).filter(Boolean).join('\n');
  if (capped) warnings.push(`only the first ${maxNodes} nodes were exported (Sheet imports at most ${SHEET_IMPORT_MAX_NODES} per file)`);
  if (approx) warnings.push(`${approx} fill${approx === 1 ? '' : 's'} (gradients or unsupported colours) were left out`);
  if (stats.missingImages) warnings.push(`${stats.missingImages} image${stats.missingImages === 1 ? '' : 's'} not available: exported as placeholder boxes`);
  if (stats.readOnly) warnings.push(`${stats.readOnly} Figma node${stats.readOnly === 1 ? '' : 's'} are copies, marked data-shephrd-readonly; changes in Sheet do not flow back`);
  warnings.push('one-way export: auto-layout, version history and distances between top-level frames are not kept');
  const html = `<!doctype html>\n<html><head><meta charset="utf-8"></head><body>\n${body}\n</body></html>\n`;
  return { canvasId: canvas.id, version: canvas.version, format: 'html', fileName: sheetFileName(canvas.name), bytes: Buffer.byteLength(html), stats, warnings, html };
}
