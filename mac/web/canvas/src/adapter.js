// OpenPencil graph <-> CanvasScene (packages/shared/src/canvases.ts, schemaVersion 1). Plain module, no DOM: the page uses it, and
// a Node renderer (the server-side PNG) can import it too. Layout is NOT run here (it needs fonts): callers run
// `computeAllLayouts(graph)` from '@open-pencil/core/layout' after graphFromScene.
//
// Model. A CanvasScene node has geometry (x, y, w, h, parent-relative) and an open `props` bag. The graph node carries the
// geometry natively (layout rewrites it) and OpenPencil's native fields are *derived* from `props` (`nativeFields`). `props`
// itself is kept verbatim beside the graph (`propsOf(graph)`), so unknown keys round-trip untouched and
// `graphFromScene(s)` -> `sceneFromGraph` is the identity for a canonical scene (see `canonicalize`).
//
// Known props (everything else is kept, never interpreted):
//   all      fill '#RRGGBB[AA]'|null  stroke  strokeWidth  radius  opacity 0..1  visible(false hides)  locked
//   FRAME    clip(false: no clipping)  layout {mode HORIZONTAL|VERTICAL, gap, padding n|[t,r,b,l], primary START|CENTER|END|SPACE_BETWEEN,
//            counter START|CENTER|END|STRETCH, hugW, hugH}
//   child    grow (share of free space)  absolute (opts out of the parent's auto-layout)
//   TEXT     text fontSize fontWeight color align left|center|right  lineHeight (multiplier)  autoW (width follows the text)
//   IMAGE    src ('data:image/png|jpeg|gif|webp;base64,…')  fit cover|contain|fill  assetHash (sha256: bytes come from the host's provideAsset)
//   any      figma (true: imported from Figma, read-only)  local (true: the user's own annotation on a Figma canvas)
//   VECTOR   d (SVG path)  viewBox [w,h]  (fill/stroke as above)
import { SceneGraph } from '@open-pencil/scene-graph';
import { parseSVGPath } from '@open-pencil/scene-graph/parse-path';

export const SCHEMA_VERSION = 1;
export const TYPES = ['FRAME', 'TEXT', 'IMAGE', 'RECT', 'VECTOR', 'GROUP', 'BOOLEAN', 'ELLIPSE', 'STAR', 'POLYGON', 'LINE'];
export const INK = '#0A1112';
export const INK_DARK = '#F0F4F4';
const PLACEHOLDER = { r: 0.5, g: 0.55, b: 0.55, a: 0.16 };

const NATIVE_TYPE = { FRAME: 'FRAME', TEXT: 'TEXT', IMAGE: 'RECTANGLE', RECT: 'RECTANGLE', VECTOR: 'VECTOR', GROUP: 'GROUP', BOOLEAN: 'BOOLEAN_OPERATION', ELLIPSE: 'ELLIPSE', STAR: 'STAR', POLYGON: 'POLYGON', LINE: 'LINE' };
const propsStore = new WeakMap(); // graph -> Map<id, props>
const pageStore = new WeakMap();  // graph -> page id
const typeStore = new WeakMap();  // graph -> Map<id, canvas type> (IMAGE and RECT are both RECTANGLE natively)
const r2 = (v) => Math.round(v * 100) / 100;

export const propsOf = (graph) => propsStore.get(graph);
export const pageIdOf = (graph) => pageStore.get(graph);
export const typesOf = (graph) => typeStore.get(graph);
/** Registers a node created outside graphFromScene (the editor adding one) so it round-trips. */
export function register(graph, id, type, props) { typeStore.get(graph).set(id, type); propsStore.get(graph).set(id, props); }

// ---- colours ----------------------------------------------------------------------------------------------------
export function parseColor(s) {
  if (typeof s !== 'string') return null;
  const m = /^#([0-9a-f]{3}|[0-9a-f]{6}|[0-9a-f]{8})$/i.exec(s.trim());
  if (!m) return null;
  let h = m[1];
  if (h.length === 3) h = [...h].map((c) => c + c).join('');
  const n = (i) => parseInt(h.slice(i, i + 2), 16) / 255;
  return { r: n(0), g: n(2), b: n(4), a: h.length === 8 ? n(6) : 1 };
}
// `#RRGGBBAA` carries its alpha in the paint's opacity (the colour's own `a` is not what the renderer multiplies by).
const solid = (color) => ({ type: 'SOLID', color: { ...color, a: 1 }, opacity: color.a, visible: true });

// ---- props -> native fields -------------------------------------------------------------------------------------
const PRIMARY = { START: 'MIN', CENTER: 'CENTER', END: 'MAX', SPACE_BETWEEN: 'SPACE_BETWEEN' };
const COUNTER = { START: 'MIN', CENTER: 'CENTER', END: 'MAX', STRETCH: 'STRETCH' };
const ALIGN = { left: 'LEFT', center: 'CENTER', right: 'RIGHT' };
const FIT = { cover: 'FILL', contain: 'FIT', fill: 'FILL' };
const STROKE_ALIGN = { inside: 'INSIDE', center: 'CENTER', outside: 'OUTSIDE' };
const dashOf = (d) => (Array.isArray(d) && d.length && d.every((v) => typeof v === 'number' && v >= 0 && Number.isFinite(v)) ? d : null);
/** A v2 solid paint ({type:'SOLID', color}); gradients are drawn later (inspector ticket) and are skipped here, not guessed. */
function paintOf(p) {
  if (!p || p.type !== 'SOLID') return null;
  const c = parseColor(p.color);
  if (!c) return null;
  const paint = solid(c);
  paint.opacity = c.a * Math.min(1, Math.max(0, num(p.opacity, 1)));
  paint.visible = p.visible !== false;
  return paint;
}
function effectOf(e) {
  const types = { DROP_SHADOW: 1, INNER_SHADOW: 1, LAYER_BLUR: 1, BACKGROUND_BLUR: 1 };
  if (!e || !types[e.type]) return null;
  const c = parseColor(e.color) || { r: 0, g: 0, b: 0, a: 0.25 };
  return { type: e.type, color: c, offset: { x: num(e.x, 0), y: num(e.y, 0) }, radius: Math.max(0, num(e.blur, 0)), spread: num(e.spread, 0), visible: e.visible !== false };
}
const num = (v, d) => (typeof v === 'number' && Number.isFinite(v) ? v : d);

function padding(p) {
  if (Array.isArray(p)) { const [t, r, b, l] = p.map((v) => Math.max(0, num(v, 0))); return { t: t ?? 0, r: r ?? t ?? 0, b: b ?? t ?? 0, l: l ?? r ?? t ?? 0 }; }
  const v = Math.max(0, num(p, 0));
  return { t: v, r: v, b: v, l: v };
}

/** The OpenPencil fields a node's props mean. `images` (graph.images) receives decoded image bytes. */
export function nativeFields(type, props, geom, parentProps, parentType, opts = {}) {
  const f = {};
  const fill = parseColor(props.fill);
  const stroke = parseColor(props.stroke);
  f.fills = fill ? [solid(fill)] : [];
  f.strokes = stroke ? [{ ...solid(stroke), weight: Math.max(0, num(props.strokeWidth, 1)), align: STROKE_ALIGN[props.strokeAlign] || 'INSIDE', ...(dashOf(props.dash) ? { dashPattern: dashOf(props.dash) } : {}) }] : [];
  f.cornerRadius = Math.max(0, num(props.radius, 0));
  // v2 (schema): rotation in degrees, per-corner radii [tl, tr, br, bl], paint list, effects.
  f.rotation = num(props.rotation, 0);
  if (Array.isArray(props.radii) && props.radii.length === 4) {
    const [tl, tr, br, bl] = props.radii.map((v) => Math.max(0, num(v, 0)));
    Object.assign(f, { independentCorners: true, topLeftRadius: tl, topRightRadius: tr, bottomRightRadius: br, bottomLeftRadius: bl });
  } else f.independentCorners = false;
  if (Array.isArray(props.fills)) f.fills = props.fills.map(paintOf).filter(Boolean);
  f.effects = Array.isArray(props.effects) ? props.effects.map(effectOf).filter(Boolean) : [];
  if (type === 'STAR' || type === 'POLYGON') f.pointCount = Math.max(3, Math.floor(num(props.pointCount, type === 'STAR' ? 5 : 3)));
  f.opacity = Math.min(1, Math.max(0, num(props.opacity, 1)));
  f.visible = props.visible !== false;
  f.locked = props.locked === true;
  if (parentType === 'FRAME' && parentProps?.layout && (parentProps.layout.mode === 'HORIZONTAL' || parentProps.layout.mode === 'VERTICAL')) {
    f.layoutGrow = Math.max(0, num(props.grow, 0));
    f.layoutPositioning = props.absolute ? 'ABSOLUTE' : 'AUTO';
  } else { f.layoutGrow = 0; f.layoutPositioning = 'AUTO'; }
  if (type === 'FRAME') {
    f.clipsContent = props.clip !== false;
    const l = props.layout;
    if (l && (l.mode === 'HORIZONTAL' || l.mode === 'VERTICAL')) {
      const p = padding(l.padding);
      Object.assign(f, {
        layoutMode: l.mode, itemSpacing: Math.max(0, num(l.gap, 0)), paddingTop: p.t, paddingRight: p.r, paddingBottom: p.b, paddingLeft: p.l,
        primaryAxisAlign: PRIMARY[l.primary] || 'MIN', counterAxisAlign: COUNTER[l.counter] || 'MIN',
        primaryAxisSizing: (l.mode === 'HORIZONTAL' ? l.hugW : l.hugH) ? 'HUG' : 'FIXED',
        counterAxisSizing: (l.mode === 'HORIZONTAL' ? l.hugH : l.hugW) ? 'HUG' : 'FIXED',
      });
    } else f.layoutMode = 'NONE';
  } else if (type === 'TEXT') {
    const color = parseColor(props.color) || parseColor(parentType ? opts.textColor ?? INK : opts.looseTextColor ?? INK);
    f.fills = color ? [solid(color)] : [];
    f.text = typeof props.text === 'string' ? props.text : '';
    f.fontSize = Math.max(1, num(props.fontSize, 16));
    f.fontWeight = num(props.fontWeight, 400);
    f.fontFamily = 'Inter';
    f.textAlignHorizontal = ALIGN[props.align] || 'LEFT';
    f.lineHeight = props.lineHeight > 0 ? { value: props.lineHeight * 100, unit: 'PERCENT' } : null;
    f.textAutoResize = props.autoW || !(geom.w > 0) ? 'WIDTH_AND_HEIGHT' : 'HEIGHT';
  } else if (type === 'IMAGE') {
    f.fills = [];
    const bytes = decodeDataUrl(props.src) || assetBytes(props, opts);
    if (!bytes && typeof props.assetHash === 'string' && !opts.assets?.has(props.assetHash)) f.fills = [solid(PLACEHOLDER)]; // a Figma image the host has not delivered yet
    if (bytes && opts.images) {
      const hash = bytes.hash;
      opts.images.set(hash, bytes.data);
      f.fills = [{ type: 'IMAGE', color: { r: 1, g: 1, b: 1, a: 1 }, opacity: 1, visible: true, imageHash: hash, imageScaleMode: FIT[props.fit] || 'FILL' }];
    }
  } else if (type === 'VECTOR') {
    f.vectorNetwork = vectorNetwork(props, geom);
  }
  return f;
}

/** A Figma image: the host delivers the bytes by hash (`provideAsset`), the scene only names them (`props.assetHash`). */
function assetBytes(props, opts) {
  const data = typeof props.assetHash === 'string' ? opts.assets?.get(props.assetHash) : null;
  return data ? { data, hash: 'asset-' + props.assetHash } : null;
}

function decodeDataUrl(src) {
  const m = typeof src === 'string' && /^data:image\/(?:png|jpeg|gif|webp);base64,([A-Za-z0-9+/=]+)$/.exec(src);
  if (!m) return null;
  try {
    const bin = atob(m[1]);
    const data = new Uint8Array(bin.length);
    for (let i = 0; i < bin.length; i++) data[i] = bin.charCodeAt(i);
    return { data, hash: 'img-' + hash32(m[1]) };
  } catch { return null; }
}
function hash32(s) { // the key the graph stores the bytes under; the scene itself keeps the data URL
  let h = 2166136261 >>> 0;
  for (let i = 0; i < s.length; i++) { h ^= s.charCodeAt(i); h = Math.imul(h, 16777619) >>> 0; }
  return h.toString(16).padStart(8, '0') + s.length.toString(16);
}

function vectorNetwork(props, geom) {
  if (typeof props.d !== 'string' || !props.d) return null;
  try {
    const net = parseSVGPath(props.d, 'NONZERO', { includeOpenRegions: true });
    const vb = Array.isArray(props.viewBox) && props.viewBox[0] > 0 && props.viewBox[1] > 0 ? props.viewBox : [geom.w || 1, geom.h || 1];
    const sx = (geom.w || vb[0]) / vb[0], sy = (geom.h || vb[1]) / vb[1];
    return {
      ...net,
      vertices: net.vertices.map((v) => ({ ...v, x: v.x * sx, y: v.y * sy })),
      segments: net.segments.map((s) => ({ ...s, tangentStart: { x: s.tangentStart.x * sx, y: s.tangentStart.y * sy }, tangentEnd: { x: s.tangentEnd.x * sx, y: s.tangentEnd.y * sy } })),
    };
  } catch { return null; }
}

// ---- scene -> graph ---------------------------------------------------------------------------------------------
/** Normalises a node list: parents before children, siblings in array order (= z-order), depth first. */
export function canonicalize(nodes) {
  const byId = new Map(nodes.map((n) => [n.id, n]));
  const kids = new Map();
  const roots = [];
  for (const n of nodes) {
    if (n.parentId === null || n.parentId === n.id || !byId.has(n.parentId)) roots.push(n);
    else (kids.get(n.parentId) || kids.set(n.parentId, []).get(n.parentId)).push(n);
  }
  const out = [], seen = new Set();
  const walk = (n) => { if (seen.has(n.id)) return; seen.add(n.id); out.push(n); for (const c of kids.get(n.id) || []) walk(c); };
  for (const n of roots) walk(n);
  for (const n of nodes) if (!seen.has(n.id)) { out.push({ ...n, parentId: null }); walk({ ...n, parentId: null }); } // a cycle becomes a root
  return out;
}

/** Builds an OpenPencil SceneGraph from a CanvasScene (`{schemaVersion, nodes}`). Layout is not run. */
export function graphFromScene(scene, opts = {}) {
  const graph = new SceneGraph();
  const page = graph.getPages()[0];
  const props = new Map();
  propsStore.set(graph, props);
  const types = new Map();
  typeStore.set(graph, types);
  pageStore.set(graph, page.id);
  graph.canvasOpts = opts;
  const nodes = canonicalize(scene.nodes);
  const byId = new Map(nodes.map((n) => [n.id, n]));
  for (const n of nodes) {
    const parent = n.parentId === null || !byId.has(n.parentId) ? null : byId.get(n.parentId);
    const p = n.props; // shared with the input and treated as immutable: an edit replaces the object (so snapshots can share nodes)
    props.set(n.id, p);
    types.set(n.id, n.type);
    const geom = { w: n.w, h: n.h };
    const f = nativeFields(n.type, p, geom, parent?.props, parent?.type, { ...opts, images: graph.images });
    graph.createNodeWithId(n.id, NATIVE_TYPE[n.type], parent ? parent.id : page.id, { name: n.name, x: n.x, y: n.y, width: n.w, height: n.h, ...f });
  }
  return graph;
}

/** Re-derives a node's native fields after its props (or its parent's) changed. */
export function applyProps(graph, id) {
  const node = graph.getNode(id), p = propsOf(graph).get(id);
  if (!node || !p) return;
  const parent = node.parentId && node.parentId !== pageIdOf(graph) ? graph.getNode(node.parentId) : null;
  const types = typesOf(graph);
  graph.updateNode(id, nativeFields(types.get(id), p, { w: node.width, h: node.height }, parent && propsOf(graph).get(parent.id), parent && types.get(parent.id), { ...(graph.canvasOpts || {}), images: graph.images }));
}


// ---- graph -> scene ---------------------------------------------------------------------------------------------
/** The CanvasScene of a graph. `reuse` (a Map id -> node from an earlier snapshot) lets an unchanged node keep its object. */
export function sceneFromGraph(graph, reuse) {
  const props = propsOf(graph), types = typesOf(graph), page = pageIdOf(graph);
  const nodes = [];
  const walk = (id, parentId) => {
    for (const cid of graph.getNode(id).childIds) {
      const g = graph.getNode(cid);
      const type = types.get(cid);
      const out = { id: cid, type, name: g.name, x: r2(g.x), y: r2(g.y), w: r2(g.width), h: r2(g.height), parentId, props: props.get(cid) };
      const old = reuse && reuse.get(cid);
      nodes.push(old && old.type === out.type && old.name === out.name && old.x === out.x && old.y === out.y && old.w === out.w && old.h === out.h && old.parentId === out.parentId && old.props === out.props ? old : out);
      walk(cid, cid);
    }
  };
  walk(page, null);
  return { schemaVersion: SCHEMA_VERSION, nodes };
}

/** Convenience: structural deep-equal for plain JSON. */
export function sameScene(a, b) { return JSON.stringify(a) === JSON.stringify(b); }
