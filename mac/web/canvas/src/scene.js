// The editor's document: an OpenPencil SceneGraph (nodes, parent tree, hit-testing) plus taffy auto-layout, behind the small
// node-list API the editor uses. The persisted form is T1's CanvasScene (`list`, built by adapter.sceneFromGraph); undo/redo
// keeps earlier lists (unchanged nodes share objects, so a history entry is cheap) and rebuilds the graph from one.
import { computeAllLayouts, sizeAutoResizingText } from '@open-pencil/core/layout';
import { graphFromScene, sceneFromGraph, applyProps, register, propsOf, typesOf, pageIdOf } from './adapter.js';
import { newId } from './ids.js';

const HISTORY_LIMIT = 200;
const r2 = (v) => Math.round(v * 100) / 100;
/** Nodes imported from Figma (`props.figma`) are read-only: the page never moves, edits, reparents or deletes them (the next Update replaces them). */
export const isFigma = (n) => !!n && n.props?.figma === true;
export const isVisible = (n) => !(n.props && n.props.visible === false);
const inLayout = (p) => !!p && p.type === 'FRAME' && !!p.props.layout && (p.props.layout.mode === 'HORIZONTAL' || p.props.layout.mode === 'VERTICAL');

export class Scene {
  /** `hooks.invalidate(ids | null)` tells the renderer which pictures went stale (null: all); `hooks.textColor` is the default text ink. */
  constructor(hooks = {}) {
    this.hooks = hooks;
    this.assets = new Map(); // sha256 -> bytes, delivered by the host
    this.hasFigma = false;
    this.figmaCanvas = false;
    this.rev = 0;
    this.past = [];
    this.future = [];
    this._list = null;
    this._byId = null;
    this.graph = null;
    this.reset([]);
  }

  get opts() { return { looseTextColor: this.hooks.looseTextColor?.(), assets: this.assets }; }

  /** Replaces the whole scene (a load): history is cleared. */
  reset(nodes, { figma = false } = {}) {
    this.figmaCanvas = figma; // the canvas came from Figma (its `source`): annotations are local even when the page has no Figma node
    this.past = []; this.future = [];
    this._build(nodes);
  }
  _build(nodes) {
    this.graph = graphFromScene({ schemaVersion: 1, nodes }, this.opts);
    this.page = pageIdOf(this.graph);
    this.props = propsOf(this.graph);
    this.types = typesOf(this.graph);
    this._last = new Map(nodes.map((n) => [n.id, n])); // a rebuilt scene shares its nodes with the list it was built from
    this.hasFigma = this.figmaCanvas || nodes.some(isFigma);
    this.relayout();
  }
  /** True when the node is imported from Figma (read-only). */
  fixed(id) { return this.props.get(id)?.figma === true; }
  /** Stores image bytes for a hash and redraws the nodes that name it. Returns the number of nodes that now show it. */
  setAsset(hash, bytes) {
    this.assets.set(hash, bytes);
    const ids = [];
    for (const [id, p] of this.props) if (p.assetHash === hash && this.types.get(id) === 'IMAGE') { applyProps(this.graph, id); ids.push(id); }
    if (ids.length) this.dirty(ids);
    return ids.length;
  }
  /** Image nodes that name an asset, with their hash. */
  assetNodes() {
    const out = [];
    for (const [id, p] of this.props) if (typeof p.assetHash === 'string' && this.types.get(id) === 'IMAGE') out.push([id, p.assetHash]);
    return out;
  }
  /** Runs auto-layout (and sizes text) over the whole graph. */
  relayout() {
    sizeAutoResizingText(this.graph, this.page); // text outside auto-layout frames (layout sizes the rest)
    computeAllLayouts(this.graph);
    this.dirty(null);
  }
  dirty(ids) { this.rev++; this._list = null; this._byId = null; this.graph.clearAbsPosCache(); this.hooks.invalidate?.(ids); }

  /** The CanvasScene node list (a snapshot; unchanged nodes keep their objects from the last snapshot). */
  get list() {
    if (this._list) return this._list;
    const s = sceneFromGraph(this.graph, this._last);
    this._last = new Map(s.nodes.map((n) => [n.id, n]));
    return (this._list = s.nodes);
  }
  get size() { return this.types.size; }

  // --- reads ------------------------------------------------------------------------------------------------------
  /** A live view of a node in CanvasScene shape (not a snapshot: read it, don't keep it across edits). */
  get(id) {
    const g = this.graph.getNode(id);
    if (!g || !this.types.has(id)) return undefined;
    return { id, type: this.types.get(id), name: g.name, x: g.x, y: g.y, w: g.width, h: g.height, parentId: g.parentId === this.page ? null : g.parentId, props: this.props.get(id) };
  }
  has(id) { return this.types.has(id); }
  childIds(id) { return this.graph.getNode(id === null ? this.page : id)?.childIds ?? []; }
  children(id) { return this.childIds(id).map((c) => this.get(c)); }
  get roots() { return this.children(null); }
  rect(id) { const g = this.graph.getNode(id); if (!g) return null; const b = this.graph.getAbsoluteBounds(id); return { x: b.x, y: b.y, w: b.width, h: b.height }; }
  isDescendant(id, ancestorId) {
    for (let p = this.graph.getNode(id)?.parentId; p; p = this.graph.getNode(p)?.parentId) if (p === ancestorId) return true;
    return false;
  }
  withDescendants(ids) {
    const out = new Set();
    const add = (id) => { out.add(id); for (const c of this.childIds(id)) add(c); };
    for (const id of ids) if (this.has(id)) add(id);
    return out;
  }
  /** Selected ids that are not inside another selected node (what a move or reparent acts on). */
  topLevel(ids) {
    const set = new Set(ids);
    return [...set].filter((id) => this.has(id) && ![...set].some((o) => o !== id && this.isDescendant(id, o)));
  }
  bounds(ids) {
    let b = null;
    for (const id of ids) {
      const r = this.rect(id);
      if (!r) continue;
      b = b ? { x: Math.min(b.x, r.x), y: Math.min(b.y, r.y), x2: Math.max(b.x2, r.x + r.w), y2: Math.max(b.y2, r.y + r.h) } : { x: r.x, y: r.y, x2: r.x + r.w, y2: r.y + r.h };
    }
    return b && { x: b.x, y: b.y, w: b.x2 - b.x, h: b.y2 - b.y };
  }

  // --- history -----------------------------------------------------------------------------------------------------
  /** Starts a gesture: the list to hand to `commit` once the edit is done. */
  begin() { return this.list; }
  /** Records `base` as one undo step if the scene differs from it. */
  commit(base) {
    if (sameList(base, this.list)) return false;
    this.past.push(base);
    if (this.past.length > HISTORY_LIMIT) this.past.shift();
    this.future = [];
    return true;
  }
  /** Back to `base` without a history entry (a cancelled gesture). */
  restore(base) { this._build(base); }
  undo() { return this._step(this.past, this.future); }
  redo() { return this._step(this.future, this.past); }
  _step(from, to) {
    const l = from.pop();
    if (!l) return false;
    to.push(this.list);
    this._build(l);
    return true;
  }
  get canUndo() { return this.past.length > 0; }
  get canRedo() { return this.future.length > 0; }

  // --- edits (each leaves the graph laid out; wrap a gesture in begin() ... commit(base)) -------------------------------
  add(partial, index) {
    const id = partial.id || newId();
    const props = { ...(partial.props || {}) };
    if (this.hasFigma) props.local = true; // the user's own mark on a Figma canvas: an Update keeps it
    const parentId = partial.parentId ?? null;
    const native = { FRAME: 'FRAME', TEXT: 'TEXT', IMAGE: 'RECTANGLE', RECT: 'RECTANGLE', VECTOR: 'VECTOR', GROUP: 'GROUP', BOOLEAN: 'BOOLEAN_OPERATION', ELLIPSE: 'ELLIPSE', STAR: 'STAR', POLYGON: 'POLYGON', LINE: 'LINE' }[partial.type];
    this.graph.createNodeWithId(id, native, parentId ?? this.page, { name: partial.name || partial.type.toLowerCase(), x: r2(partial.x || 0), y: r2(partial.y || 0), width: Math.max(0, r2(partial.w || 0)), height: Math.max(0, r2(partial.h || 0)) });
    register(this.graph, id, partial.type, props);
    if (index !== undefined) this.graph.insertChildAt(id, parentId ?? this.page, index);
    applyProps(this.graph, id);
    this.relayout();
    return this.get(id);
  }
  update(id, patch) { return this.updateMany(new Map([[id, patch]])); }
  /** `patches`: Map<id, {x,y,w,h,name,props}>. A `props` patch is merged; a null prop deletes the key. */
  updateMany(patches) {
    let layout = false, any = false;
    for (const [id, d] of patches) {
      const g = this.graph.getNode(id);
      if (!g || !this.has(id) || this.fixed(id)) continue;
      const ch = {};
      if (d.name !== undefined) ch.name = d.name;
      for (const [k, key] of [['x', 'x'], ['y', 'y'], ['w', 'width'], ['h', 'height']]) if (d[k] !== undefined) { ch[key] = r2(d[k]); if (k === 'w' || k === 'h') layout = true; }
      if (Object.keys(ch).length) this.graph.updateNode(id, ch);
      if (d.props) {
        const next = { ...this.props.get(id) };
        for (const [k, v] of Object.entries(d.props)) if (v === null) delete next[k]; else next[k] = v;
        this.props.set(id, next);
        applyProps(this.graph, id);
        for (const c of this.childIds(id)) applyProps(this.graph, c); // children read their parent's layout props
        layout = true;
      }
      any = true;
    }
    if (!any) return false;
    if (layout) this.relayout(); else this.dirty(null);
    return true;
  }
  /** Moves nodes by (dx, dy); a node an auto-layout parent positions stays put. */
  move(ids, dx, dy) {
    const m = new Map();
    for (const id of this.topLevel(ids)) {
      const n = this.get(id);
      if (inLayout(n.parentId === null ? null : this.get(n.parentId)) && !n.props.absolute) continue;
      m.set(id, { x: n.x + dx, y: n.y + dy });
    }
    return this.updateMany(m);
  }
  /** Sets absolute node positions (drag: start position + delta), no layout pass, no history. */
  setPositions(starts, dx, dy) {
    for (const [id, p] of starts) if (!this.fixed(id)) this.graph.updateNode(id, { x: r2(p.x + dx), y: r2(p.y + dy) });
    this.dirty(null);
  }
  remove(ids) {
    ids = [...ids].filter((id) => !this.fixed(id));
    const gone = [...this.withDescendants(ids)];
    if (!gone.length) return false;
    for (const id of this.topLevel(ids)) this.graph.deleteNode(id);
    for (const id of gone) { this.props.delete(id); this.types.delete(id); }
    this.relayout();
    return true;
  }
  /** Moves nodes (keeping their on-canvas position) into `parentId` (null: root), on top of its children. */
  reparent(ids, parentId) {
    const origin = parentId === null ? { x: 0, y: 0 } : this.rect(parentId);
    if (!origin) return false;
    const moved = this.topLevel(ids).filter((id) => !this.fixed(id) && id !== parentId && !(parentId !== null && this.isDescendant(parentId, id)) && this.get(id).parentId !== parentId);
    if (!moved.length) return false;
    for (const id of moved) {
      const a = this.rect(id);
      this.graph.reparentNode(id, parentId ?? this.page);
      this.graph.updateNode(id, { x: r2(a.x - origin.x), y: r2(a.y - origin.y) });
      applyProps(this.graph, id);
    }
    this.relayout();
    return true;
  }

  // --- hit testing (OpenPencil's, with the canvas's rules on top) -------------------------------------------------------
  /** The id of the topmost node at the canvas point, or null. A GROUP is atomic (its outermost group is returned). */
  hit(px, py) {
    const n = this.graph.hitTestDeep(px, py, this.page);
    if (!n || !this.has(n.id)) return null;
    let id = n.id;
    for (let p = this.graph.getNode(id).parentId; p && p !== this.page; p = this.graph.getNode(p).parentId) if (this.types.get(p) === 'GROUP') id = p;
    const g = this.graph.getNode(id);
    return g.locked || !g.visible ? null : id;
  }
  /** What a marquee (canvas-space rect) selects: the nodes it touches. A container only partly covered gives way to its
   *  children; a fully covered one, a group or an empty frame is taken whole. */
  marquee(rx, ry, rw, rh) {
    const x2 = rx + rw, y2 = ry + rh, out = [];
    const walk = (id) => {
      const g = this.graph.getNode(id);
      if (!g.visible || g.locked) return;
      const r = this.rect(id);
      if (!(r.x <= x2 && r.x + r.w >= rx && r.y <= y2 && r.y + r.h >= ry)) return;
      const cs = g.childIds;
      const covered = r.x >= rx && r.y >= ry && r.x + r.w <= x2 && r.y + r.h <= y2;
      if (this.types.get(id) === 'GROUP' || !cs.length || covered) { out.push(id); return; }
      for (const c of cs) walk(c);
    };
    for (const id of this.childIds(null)) walk(id);
    return out;
  }
  /** The deepest FRAME whose rect holds the point, ignoring `exclude`d ids (null: none). */
  frameAt(px, py, exclude) {
    let found = null;
    const walk = (id) => {
      const g = this.graph.getNode(id);
      if (this.types.get(id) !== 'FRAME' || !g.visible || (exclude && exclude.has(id))) return;
      const r = this.rect(id);
      if (px < r.x || px > r.x + r.w || py < r.y || py > r.y + r.h) return;
      found = id;
      for (const c of g.childIds) walk(c);
    };
    for (const id of this.childIds(null)) walk(id);
    return found;
  }
}

function sameList(a, b) {
  if (a === b) return true;
  if (a.length !== b.length) return false;
  for (let i = 0; i < a.length; i++) if (a[i] !== b[i]) return false;
  return true;
}
