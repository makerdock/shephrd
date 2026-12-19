import { createHash } from 'node:crypto';
import type { CanvasNode } from '@shephrd/shared';
import { CANVAS_FIGMA_LIMITS, CANVAS_LIMITS } from '@shephrd/shared';

/**
 * Figma page → canvas nodes. Pure: Figma's JSON in, scene nodes out; no network, no files.
 *
 * - Positions come from `absoluteBoundingBox` (Figma has already resolved auto-layout), turned into parent-relative
 *   coordinates. The auto-layout settings ride along as `props.figmaLayout` for agents but are not applied, so the page
 *   never re-lays a frame out and moves what Figma placed.
 * - Containers (FRAME, COMPONENT, INSTANCE, SECTION…) become FRAME, GROUP stays GROUP, TEXT stays TEXT, rectangles and
 *   ellipses become RECT, a vector with path geometry becomes VECTOR. A leaf Figma can't be drawn from (no path, boolean
 *   op, mask) is listed in `rasterize`: the importer asks Figma for a PNG of it and the node becomes an IMAGE.
 * - Solid fills and strokes map to colours; gradients and image fills on a container are approximated and counted.
 *   An image fill on a RECT/ELLIPSE makes it an IMAGE node; on a container it adds an IMAGE child behind the children.
 * - Every node keeps `figma: true`, `figmaId`, `figmaType` in props: the page treats `figma` nodes as read-only (F5). Nodes the
 *   user adds on top carry `local: true` and are never touched by an import.
 * - Names and text are untrusted: capped, never interpreted.
 *
 * Unknown node types are not dropped silently: they are counted in `unknownTypes` (the canary test fails on one).
 */

type Json = Record<string, unknown>;
const obj = (v: unknown): Json | null => (v && typeof v === 'object' && !Array.isArray(v) ? (v as Json) : null);
const arr = (v: unknown): unknown[] => (Array.isArray(v) ? v : []);
const num = (v: unknown, d = 0): number => (typeof v === 'number' && Number.isFinite(v) ? v : d);
const str = (v: unknown): string | null => (typeof v === 'string' ? v : null);

const CONTAINERS = new Set(['FRAME', 'COMPONENT', 'COMPONENT_SET', 'INSTANCE', 'SECTION', 'SLIDE', 'SLIDE_ROW', 'SLIDE_GRID']);
const SHAPES = new Set(['RECTANGLE', 'ELLIPSE']);
const PATHS = new Set(['VECTOR', 'LINE', 'STAR', 'REGULAR_POLYGON', 'POLYGON']);
const RASTER_ONLY = new Set(['BOOLEAN_OPERATION', 'SLICE', 'STICKY', 'SHAPE_WITH_TEXT', 'CONNECTOR', 'TABLE', 'WIDGET', 'EMBED', 'LINK_UNFURL', 'MEDIA', 'STAMP', 'HIGHLIGHT', 'WASHI_TAPE', 'CODE_BLOCK']);
/** Node types the mapper knows; anything else is `unknown`. */
const KNOWN = new Set(['GROUP', 'TEXT', ...CONTAINERS, ...SHAPES, ...PATHS, ...RASTER_ONLY]);

export interface MapOptions {
  maxNodes?: number;
  /** imageRef → {hash, ext} for image fills already downloaded; a ref not in the map gets a placeholder IMAGE. */
  images?: ReadonlyMap<string, { hash: string; ext: string }>;
}

export interface MapResult {
  nodes: CanvasNode[];
  truncated: boolean;
  /** Figma ids of leaf nodes that need a render; the importer fills `props.assetHash` on the IMAGE nodes it made for them. */
  rasterize: string[];
  /** Every image fill ref the page uses (so the importer downloads only these). */
  imageRefs: string[];
  unknownTypes: string[];
  approximated: number;
  warnings: string[];
}

const hex2 = (n: number) => Math.round(Math.min(1, Math.max(0, n)) * 255).toString(16).padStart(2, '0');
/** A Figma colour {r,g,b,a: 0..1} with an extra opacity → `#rrggbb` or `#rrggbbaa`. */
export function colorHex(c: unknown, opacity = 1): string | null {
  const o = obj(c);
  if (!o) return null;
  const a = num(o.a, 1) * opacity;
  const base = `#${hex2(num(o.r))}${hex2(num(o.g))}${hex2(num(o.b))}`;
  return a >= 0.999 ? base : `${base}${hex2(a)}`;
}

/** Scene ids allow `[\w.:-]` up to 64: instance ids (`I12:3;45:6`) are rewritten, long ones hashed. The original is `props.figmaId`. */
export function sceneId(figmaId: string): string {
  const id = figmaId.replace(/;/g, '_').replace(/[^\w.:-]/g, '-');
  return id.length <= CANVAS_LIMITS.nodeId ? id : `h-${createHash('sha1').update(figmaId).digest('hex').slice(0, 24)}`;
}

const clip = (s: string, n: number) => s.replace(/[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]/g, ' ').slice(0, n);

interface Paint {
  fill: string | null;
  image: string | null;
  approx: boolean;
}
function paintOf(paints: unknown): Paint {
  // Figma lists paints bottom to top: the visible paint on top is the last one.
  for (const raw of [...arr(paints)].reverse()) {
    const p = obj(raw);
    if (!p || p.visible === false) continue;
    const op = num(p.opacity, 1);
    if (p.type === 'SOLID') return { fill: colorHex(p.color, op), image: null, approx: false };
    if (p.type === 'IMAGE') return { fill: null, image: str(p.imageRef), approx: false };
    if (typeof p.type === 'string' && p.type.startsWith('GRADIENT')) {
      const stop = obj(arr(p.gradientStops)[0]);
      return { fill: colorHex(stop?.color, op), image: null, approx: true };
    }
  }
  return { fill: null, image: null, approx: false };
}

function layoutOf(n: Json): Json | null {
  const mode = str(n.layoutMode);
  if (mode !== 'HORIZONTAL' && mode !== 'VERTICAL') return null;
  return {
    mode,
    gap: num(n.itemSpacing),
    padding: [num(n.paddingTop), num(n.paddingRight), num(n.paddingBottom), num(n.paddingLeft)],
    primary: str(n.primaryAxisAlignItems) ?? 'MIN',
    counter: str(n.counterAxisAlignItems) ?? 'MIN',
  };
}

export function mapPage(page: unknown, opts: MapOptions = {}): MapResult {
  const max = opts.maxNodes ?? CANVAS_FIGMA_LIMITS.nodes;
  const out: MapResult = { nodes: [], truncated: false, rasterize: [], imageRefs: [], unknownTypes: [], approximated: 0, warnings: [] };
  const refs = new Set<string>();
  const unknown = new Set<string>();
  const used = new Set<string>();
  const warn = (w: string) => void (out.warnings.length < 50 && out.warnings.push(w));
  const root = obj(page);
  if (!root) return out;

  const uniqueId = (figmaId: string): string => {
    const first = sceneId(figmaId);
    let id = first;
    for (let i = 2; used.has(id); i++) id = `${first.slice(0, 58)}-${i}`;
    used.add(id);
    return id;
  };

  const imageProps = (ref: string | null): Json => {
    if (!ref) return {};
    refs.add(ref);
    const img = opts.images?.get(ref);
    return img ? { assetHash: img.hash, assetExt: img.ext } : {};
  };

  const walk = (raw: unknown, parent: { id: string; x: number; y: number } | null, depth: number) => {
    const n = obj(raw);
    if (!n) return;
    if (out.nodes.length >= max || depth > 60) {
      out.truncated = true;
      return;
    }
    const figmaId = str(n.id);
    const type = str(n.type);
    if (!figmaId || !type) return;
    if (!KNOWN.has(type)) unknown.add(type);
    const box = obj(n.absoluteBoundingBox);
    const ax = num(box?.x);
    const ay = num(box?.y);
    const w = Math.max(0, num(box?.width));
    const h = Math.max(0, num(box?.height));
    const id = uniqueId(figmaId);
    const base: Json = { figma: true, figmaId: clip(figmaId, 200), figmaType: clip(type, 40) };
    if (n.visible === false) base.visible = false;
    if (typeof n.opacity === 'number' && n.opacity < 1) base.opacity = n.opacity;
    if (n.rotation) base.rotation = num(n.rotation);
    if (n.isMask) base.isMask = true;

    const fillP = paintOf(n.fills);
    const strokeP = paintOf(n.strokes);
    if (fillP.approx || strokeP.approx) {
      out.approximated++;
      base.approx = true;
    }
    const style: Json = {};
    if (fillP.fill) style.fill = fillP.fill;
    if (strokeP.fill) {
      style.stroke = strokeP.fill;
      style.strokeWidth = num(n.strokeWeight, 1);
    }
    const radius = typeof n.cornerRadius === 'number' ? n.cornerRadius : Array.isArray(n.rectangleCornerRadii) ? num((n.rectangleCornerRadii as unknown[])[0]) : 0;
    if (radius) style.radius = radius;

    const mk = (t: CanvasNode['type'], props: Json, nid = id, par = parent, x = ax, y = ay, nw = w, nh = h): CanvasNode => {
      const node: CanvasNode = {
        id: nid,
        type: t,
        name: clip(str(n.name) ?? type.toLowerCase(), CANVAS_LIMITS.nodeName),
        x: Math.round((x - (par?.x ?? 0)) * 100) / 100,
        y: Math.round((y - (par?.y ?? 0)) * 100) / 100,
        w: nw,
        h: nh,
        parentId: par?.id ?? null,
        props: props as Record<string, unknown>,
      };
      out.nodes.push(node);
      return node;
    };

    if (CONTAINERS.has(type) || type === 'GROUP') {
      const props: Json = { ...base, ...(type === 'GROUP' ? {} : style) };
      if (type !== 'GROUP') {
        props.clip = n.clipsContent !== false;
        const lay = layoutOf(n);
        if (lay) props.figmaLayout = lay;
      }
      mk(type === 'GROUP' ? 'GROUP' : 'FRAME', props);
      const me = { id, x: ax, y: ay };
      if (fillP.image && type !== 'GROUP') {
        // An image fill on a container is an IMAGE child behind the real children.
        const bg = uniqueId(`${figmaId}-bg`);
        mk('IMAGE', { figma: true, figmaId: clip(figmaId, 200), figmaType: 'IMAGE_FILL', ...imageProps(fillP.image) }, bg, me);
      }
      for (const c of arr(n.children)) walk(c, me, depth + 1);
      return;
    }
    if (type === 'TEXT') {
      const st = obj(n.style) ?? {};
      const size = num(st.fontSize, 14);
      const lh = num(st.lineHeightPx);
      const align = str(st.textAlignHorizontal)?.toLowerCase();
      const props: Json = {
        ...base,
        text: clip(str(n.characters) ?? '', 5000),
        fontSize: size,
        fontWeight: num(st.fontWeight, 400),
        fontFamily: clip(str(st.fontFamily) ?? '', 80),
        ...(align === 'center' || align === 'right' ? { align } : {}),
        ...(lh > 0 && size > 0 ? { lineHeight: Math.round((lh / size) * 100) / 100 } : {}),
        ...(fillP.fill ? { color: fillP.fill, fill: fillP.fill } : {}),
      };
      mk('TEXT', props);
      return;
    }
    if (SHAPES.has(type)) {
      if (fillP.image) {
        mk('IMAGE', { ...base, ...imageProps(fillP.image), ...(radius ? { radius } : {}) });
        return;
      }
      const props: Json = { ...base, ...style };
      if (type === 'ELLIPSE') props.radius = Math.min(w, h) / 2;
      mk('RECT', props);
      return;
    }
    if (PATHS.has(type)) {
      const geo = obj(arr(n.fillGeometry)[0]) ?? obj(arr(n.strokeGeometry)[0]);
      const d = str(geo?.path);
      if (d && d.length <= 20_000) {
        mk('VECTOR', { ...base, ...style, d, viewBox: [w || 1, h || 1] });
        return;
      }
    }
    // Everything else: a leaf Figma has to draw (boolean op, a vector without geometry, a sticky…). Containers handled above.
    if (!KNOWN.has(type)) warn(`unknown node type ${clip(type, 40)}: rendered by Figma`);
    out.rasterize.push(figmaId);
    mk('IMAGE', { ...base, rendered: true });
  };

  for (const c of arr(root.children)) walk(c, null, 0);
  out.imageRefs = [...refs];
  out.unknownTypes = [...unknown].map((t) => clip(t, 40)).slice(0, 20);
  if (out.truncated) warn(`the page has more than ${max} nodes; the rest is left out`);
  if (out.approximated) warn(`${out.approximated} node(s) have a gradient: drawn with its first colour`);
  return out;
}
