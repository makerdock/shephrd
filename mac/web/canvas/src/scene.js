// The scene graph: an immutable-by-convention node list (array order is z-order), derived indexes (children, absolute
// rects), hit-testing, edit operations and undo/redo. A node object is never mutated: an edit replaces it, so a history
// entry is just the previous array (shared node objects, cheap even at thousands of nodes).
import { relayout } from './layout.js';
import { newId } from './ids.js';

const HISTORY_LIMIT = 200;
const r2 = (v) => Math.round(v * 100) / 100;
export const isVisible = (n) => !(n.props && n.props.visible === false);
export const clips = (n) => n.type === 'FRAME' && !(n.props && n.props.clip === false);
const inLayout = (p) => !!p && p.type === 'FRAME' && !!p.props.layout && (p.props.layout.mode === 'HORIZONTAL' || p.props.layout.mode === 'VERTICAL');

export class Scene {
  constructor() {
    this.list = [];
    this.version = 0;
    this.past = [];
    this.future = [];
    this._ix = null;
  }

  /** Replaces the whole scene (a load): history is cleared. */
  reset(nodes, version = 0) {
    this.list = relayout(nodes);
    this.version = version;
    this.past = [];
    this.future = [];
    this._ix = null;
  }

  // --- indexes ---------------------------------------------------------------------------------------------------
  get ix() {
    if (this._ix) return this._ix;
    const byId = new Map(), kids = new Map(), roots = [];
    for (const n of this.list) byId.set(n.id, n);
    for (const n of this.list) {
      if (n.parentId === null || !byId.has(n.parentId)) { roots.push(n); continue; }
      let a = kids.get(n.parentId);
      if (!a) kids.set(n.parentId, (a = []));
      a.push(n);
    }
    const abs = new Map();
    const walk = (n, ox, oy) => {
      const x = ox + n.x, y = oy + n.y;
      abs.set(n.id, { x, y, w: n.w, h: n.h });
      for (const c of kids.get(n.id) || []) walk(c, x, y);
    };
    for (const n of roots) walk(n, 0, 0);
    return (this._ix = { byId, kids, roots, abs });
  }
  get(id) { return this.ix.byId.get(id); }
  children(id) { return id === null ? this.ix.roots : this.ix.kids.get(id) || []; }
  rect(id) { return this.ix.abs.get(id); }
  get size() { return this.list.length; }

  isDescendant(id, ancestorId) {
    for (let p = this.get(id); p; p = p.parentId === null ? undefined : this.get(p.parentId)) if (p.parentId === ancestorId) return true;
    return false;
  }
  /** `ids` plus every descendant. */
  withDescendants(ids) {
    const out = new Set();
    const add = (id) => { out.add(id); for (const c of this.children(id)) add(c.id); };
    for (const id of ids) if (this.get(id)) add(id);
    return out;
  }
  /** Selected ids that are not inside another selected node (what a move or reparent acts on). */
  topLevel(ids) {
    const set = new Set(ids);
    return [...set].filter((id) => this.get(id) && ![...set].some((o) => o !== id && this.isDescendant(id, o)));
  }
  /** The union of the nodes' absolute rects, or null. */
  bounds(ids) {
    let b = null;
    for (const id of ids) {
      const r = this.rect(id);
      if (!r) continue;
      b = b ? { x: Math.min(b.x, r.x), y: Math.min(b.y, r.y), x2: Math.max(b.x2, r.x + r.w), y2: Math.max(b.y2, r.y + r.h) } : { x: r.x, y: r.y, x2: r.x + r.w, y2: r.y + r.h };
    }
    return b && { x: b.x, y: b.y, w: b.x2 - b.x, h: b.y2 - b.y };
  }

  // --- history ---------------------------------------------------------------------------------------------------
  /** Sets the list and records the previous one for undo. */
  set(list) {
    const next = relayout(list);
    if (sameList(next, this.list)) return false;
    this._record(this.list);
    this.list = next;
    this._ix = null;
    return true;
  }
  /** Sets the list without a history entry (mid-drag); pair with `commit(base)`. */
  live(list) { this.list = relayout(list); this._ix = null; }
  /** Records `base` (the list before a live edit) as one undo step, if anything changed. */
  commit(base) {
    if (sameList(base, this.list)) return false;
    this._record(base);
    return true;
  }
  _record(l) {
    this.past.push(l);
    if (this.past.length > HISTORY_LIMIT) this.past.shift();
    this.future = [];
  }
  undo() { return this._step(this.past, this.future); }
  redo() { return this._step(this.future, this.past); }
  _step(from, to) {
    const l = from.pop();
    if (!l) return false;
    to.push(this.list);
    this.list = l;
    this._ix = null;
    return true;
  }
  get canUndo() { return this.past.length > 0; }
  get canRedo() { return this.future.length > 0; }

  // --- edits ----------------------------------------------------------------------------------------------------
  /** Adds a node (default: on top). x/y are relative to `parentId`. Returns the stored node. */
  add(partial, index, opts = {}) {
    const n = { id: partial.id || newId(), type: partial.type, name: partial.name || partial.type.toLowerCase(), x: r2(partial.x || 0), y: r2(partial.y || 0),
      w: Math.max(0, r2(partial.w || 0)), h: Math.max(0, r2(partial.h || 0)), parentId: partial.parentId ?? null, props: partial.props || {} };
    const list = this.list.slice();
    list.splice(index ?? list.length, 0, n);
    if (opts.live) this.live(list); else this.set(list);
    return this.get(n.id);
  }
  update(id, patch, opts) { return this.updateMany(new Map([[id, patch]]), opts); }
  /** `patches`: Map<id, partial node | (node) => partial node>. A `props` patch is merged; a null prop deletes the key. */
  updateMany(patches, { live = false } = {}) {
    let changed = false;
    const list = this.list.map((n) => {
      const p = patches.get(n.id);
      if (!p) return n;
      const d = typeof p === 'function' ? p(n) : p;
      const out = { ...n, ...d };
      if (d.props) {
        out.props = { ...n.props };
        for (const [k, v] of Object.entries(d.props)) if (v === null) delete out.props[k]; else out.props[k] = v;
      }
      for (const k of ['x', 'y', 'w', 'h']) out[k] = r2(out[k]);
      changed = true;
      return out;
    });
    if (!changed) return false;
    if (live) this.live(list); else this.set(list);
    return true;
  }
  /** Moves nodes by (dx, dy); a node an auto-layout parent positions stays put. */
  move(ids, dx, dy, opts) {
    const m = new Map();
    for (const id of this.topLevel(ids)) {
      const n = this.get(id);
      if (inLayout(n.parentId === null ? null : this.get(n.parentId)) && !n.props.absolute) continue;
      m.set(id, { x: n.x + dx, y: n.y + dy });
    }
    return this.updateMany(m, opts);
  }
  remove(ids) {
    const gone = this.withDescendants(ids);
    if (!gone.size) return false;
    return this.set(this.list.filter((n) => !gone.has(n.id)));
  }
  /** Moves nodes (keeping their on-canvas position) into `parentId` (null: root), on top of its children. */
  reparent(ids, parentId, opts = {}) {
    const origin = parentId === null ? { x: 0, y: 0 } : this.rect(parentId);
    if (!origin) return false;
    const moved = new Set(this.topLevel(ids).filter((id) => id !== parentId && !(parentId !== null && this.isDescendant(parentId, id)) && this.get(id).parentId !== parentId));
    if (!moved.size) return false;
    const keep = [], lifted = [];
    for (const n of this.list) {
      if (!moved.has(n.id)) { keep.push(n); continue; }
      const a = this.rect(n.id);
      lifted.push({ ...n, parentId, x: r2(a.x - origin.x), y: r2(a.y - origin.y) });
    }
    const list = keep.concat(lifted);
    if (opts.live) this.live(list); else this.set(list);
    return true;
  }

  // --- hit testing ----------------------------------------------------------------------------------------------
  /** The id of the topmost node at the canvas point, or null. A GROUP is atomic (its outermost group is returned).
   *  Hidden and locked nodes are skipped, as are `exclude`d ids and their descendants. */
  hit(px, py, exclude) {
    const test = (n) => {
      if (!isVisible(n) || n.props.locked || (exclude && exclude.has(n.id))) return null;
      const r = this.rect(n.id);
      const inside = px >= r.x && px <= r.x + r.w && py >= r.y && py <= r.y + r.h;
      const cs = this.children(n.id);
      if (n.type === 'GROUP') {
        for (let i = cs.length - 1; i >= 0; i--) if (test(cs[i])) return n.id;
        return null;
      }
      if (!inside && clips(n)) return null;
      for (let i = cs.length - 1; i >= 0; i--) { const h = test(cs[i]); if (h) return h; }
      return inside ? n.id : null;
    };
    const roots = this.ix.roots;
    for (let i = roots.length - 1; i >= 0; i--) { const h = test(roots[i]); if (h) return h; }
    return null;
  }
  /** What a marquee (canvas-space rect) selects: the nodes it touches. A container the marquee only partly covers
   *  gives way to its children; a fully covered one, a group or an empty frame is taken whole. */
  marquee(rx, ry, rw, rh) {
    const x2 = rx + rw, y2 = ry + rh;
    const out = [];
    const walk = (n) => {
      if (!isVisible(n) || n.props.locked) return;
      const r = this.rect(n.id);
      if (!(r.x <= x2 && r.x + r.w >= rx && r.y <= y2 && r.y + r.h >= ry)) return;
      const cs = this.children(n.id);
      const covered = r.x >= rx && r.y >= ry && r.x + r.w <= x2 && r.y + r.h <= y2;
      if (n.type === 'GROUP' || !cs.length || covered) { out.push(n.id); return; }
      for (const c of cs) walk(c);
    };
    for (const n of this.ix.roots) walk(n);
    return out;
  }
  /** The deepest FRAME whose rect holds the point, ignoring `exclude`d ids and their descendants (null: none). */
  frameAt(px, py, exclude) {
    let found = null;
    const walk = (n) => {
      if (n.type !== 'FRAME' || !isVisible(n) || (exclude && exclude.has(n.id))) return;
      const r = this.rect(n.id);
      if (px < r.x || px > r.x + r.w || py < r.y || py > r.y + r.h) return;
      found = n.id;
      for (const c of this.children(n.id)) walk(c);
    };
    for (const n of this.ix.roots) walk(n);
    return found;
  }
}

function sameList(a, b) {
  if (a === b) return true;
  if (a.length !== b.length) return false;
  for (let i = 0; i < a.length; i++) if (a[i] !== b[i]) return false;
  return true;
}
