// The page's edit-ops client (Figma-like M1), used only when the host loads a canvas with `{ ops: true }` (the server's
// SHEPHRD_CANVAS_SCHEMA_V2 flag is on). Instead of saving whole scenes, the page turns each edit into shared canvas ops
// (packages/shared/src/canvas-ops.ts), sends them to `POST …/ops`, and builds undo/redo from the inverse ops the server returns.
//
// No DOM here: the page wires it in main.js, the tests drive it with a fake transport.
//   transport.post(baseVersion, ops) -> Promise<{ status, body }>   200 { canvas, inverse } | 400/409 { error, currentVersion? } | 404 ops off
//   transport.fetch()                -> Promise<{ status, body }>   200 Canvas
// Everything runs one request at a time. 409 (stale base): refetch, then retry the same ops on the new version (ops address nodes
// by id, so they rebase); the page is then reloaded from the server's scene. 400: the edit was refused; the page is put back to
// the server's scene and nothing enters the history. 404: ops are off on the server; `onDisabled` lets the page fall back to saves.
import { applyCanvasOps, CANVAS_OPS_MAX } from '../../../../packages/shared/src/canvas-ops.ts';

export const FLUSH_MS = 250;     // edits that follow each other within this go out as one batch (one undo step)
export const MAX_RETRIES = 3;    // 409s in a row before giving up
export const HISTORY_LIMIT = 200;

const propsEqual = (a, b) => a === b || JSON.stringify(a) === JSON.stringify(b);
const asNode = (n) => ({ id: n.id, type: n.type, name: n.name, x: n.x, y: n.y, w: n.w, h: n.h, parentId: n.parentId ?? null, props: n.props ?? {} });

/**
 * The ops that turn node list `prev` into `next` (both in paint order). Adds (parents first), reparents, removes (subtree roots
 * only), updates, then `move`s that fix the paint order. Throws `CanvasOpError` when the result is not a valid batch.
 */
export function diffOps(prev, next) {
  const pm = new Map(prev.map((n) => [n.id, n]));
  const nm = new Map(next.map((n) => [n.id, n]));
  const ops = [];
  const addedIds = new Set(next.filter((n) => !pm.has(n.id)).map((n) => n.id));
  const seen = new Set();
  const add = (n) => {
    if (seen.has(n.id)) return;
    seen.add(n.id);
    if (n.parentId !== null && addedIds.has(n.parentId)) add(nm.get(n.parentId));
    ops.push({ op: 'add', node: asNode(n) });
  };
  for (const n of next) if (addedIds.has(n.id)) add(n);
  for (const n of next) {
    const p = pm.get(n.id);
    if (p && (p.parentId ?? null) !== (n.parentId ?? null)) ops.push({ op: 'move', id: n.id, parentId: n.parentId ?? null });
  }
  for (const p of prev) if (!nm.has(p.id) && (p.parentId === null || nm.has(p.parentId) || !pm.has(p.parentId))) ops.push({ op: 'remove', id: p.id });
  for (const n of next) {
    const p = pm.get(n.id);
    if (!p || p === n) continue;
    const patch = {};
    if (p.name !== n.name) patch.name = n.name;
    for (const k of ['x', 'y', 'w', 'h']) if (p[k] !== n[k]) patch[k] = n[k];
    const set = {}, unset = [];
    for (const k of Object.keys(n.props ?? {})) if (!Object.hasOwn(p.props ?? {}, k) || !propsEqual(p.props[k], n.props[k])) set[k] = n.props[k];
    for (const k of Object.keys(p.props ?? {})) if (!Object.hasOwn(n.props ?? {}, k)) unset.push(k);
    if (Object.keys(set).length) patch.props = set;
    if (unset.length) patch.unsetProps = unset;
    if (Object.keys(patch).length) ops.push({ op: 'update', id: n.id, patch });
  }
  if (!ops.length && prev.length === next.length && prev.every((n, i) => n.id === next[i].id)) return ops;
  // Paint order: replay on the shared applyCanvasOps, then move what is out of place (front to back, so each move settles one slot).
  const order = applyChunked(prev.map(asNode), ops).map((n) => n.id);
  for (let i = 0; i < next.length; i++) {
    if (order[i] === next[i].id) continue;
    order.splice(order.indexOf(next[i].id), 1);
    order.splice(i, 0, next[i].id);
    ops.push({ op: 'move', id: next[i].id, parentId: next[i].parentId ?? null, index: i });
  }
  return ops;
}

/** `applyCanvasOps` over a list of any length (the shared function takes at most CANVAS_OPS_MAX at a time). Returns the new node list. */
function applyChunked(nodes, ops) {
  let scene = { schemaVersion: 2, nodes };
  for (let i = 0; i < ops.length; i += CANVAS_OPS_MAX) scene = applyCanvasOps(scene, ops.slice(i, i + CANVAS_OPS_MAX)).scene;
  return scene.nodes;
}

export class OpsRejected extends Error { constructor(message) { super(message); this.name = 'OpsRejected'; } }
export class OpsFailed extends Error { constructor(message) { super(message); this.name = 'OpsFailed'; } }
export class OpsDisabled extends Error { constructor() { super('edit ops are not enabled on this server'); this.name = 'OpsDisabled'; } }

const LOST = 'An edit you made meanwhile no longer fits and was not kept.';
const errorText = (res, what) => `${what}: ${res.body?.error ?? `HTTP ${res.status}`}`;

export class OpsClient {
  /**
   * @param {object} o
   * @param {{post: Function, fetch: Function}} o.transport
   * @param {number} o.version        the canvas version the page holds
   * @param {object[]} [o.committed]  the node list the server has, if the page may already have moved on from it
   * @param {() => object[]} o.getCurrent   the page's node list now
   * @param {(nodes: object[], version: number, scene: object) => void} o.onScene   replace the page's scene (must make `getCurrent` return it)
   * @param {(state: object) => void} [o.onState]
   * @param {() => void} [o.onDisabled]
   */
  constructor({ transport, version, committed, getCurrent, onScene, onState, onDisabled, flushMs = FLUSH_MS }) {
    Object.assign(this, { transport, version, getCurrent, onScene, onState, onDisabled, flushMs });
    this.committed = committed ?? getCurrent(); // what the server has, in the page's own shape: a diff against it holds only real edits
    this.lost = false;             // the note names an edit that was not kept: the page keeps it until dismissed
    this.undoStack = [];           // each entry: the ops that undo one batch
    this.redoStack = [];
    this.chain = Promise.resolve();
    this.timer = null;
    this.status = 'idle';          // idle | saving | saved | rejected | failed | disabled
    this.error = null;
    this.disabled = false;
  }

  get canUndo() { return this.undoStack.length > 0 || this.timer !== null; }
  get canRedo() { return this.redoStack.length > 0; }
  get state() { return { status: this.status, error: this.error, lost: this.lost, canUndo: this.canUndo, canRedo: this.canRedo, version: this.version }; }
  _emit(status = this.status, error = null) { this.status = status; this.error = error; this.lost = typeof error === 'string' && error.includes(LOST); this.onState?.(this.state); }
  _queue(task) { const p = this.chain.then(task); this.chain = p.catch(() => {}); return p; }

  /** The page has a new edit: batch it with the ones that follow within `flushMs`. */
  edited() {
    if (this.disabled) return;
    clearTimeout(this.timer);
    this.timer = setTimeout(() => { this.timer = null; this.flush().catch(() => {}); }, this.flushMs);
    this._emit(this.status);
  }
  /** Sends what is pending now. Resolves once the server has it (or the edit was refused or failed). */
  flush() {
    clearTimeout(this.timer); this.timer = null;
    return this._queue(() => this._flush());
  }
  /** The page loaded a scene of its own (a host load): drop everything we held. */
  reset(version) {
    clearTimeout(this.timer); this.timer = null;
    this.version = version; this.committed = this.getCurrent();
    this.undoStack = []; this.redoStack = []; this.disabled = false; this.rebased = false;
    this._emit('idle');
  }

  async _flush() {
    if (this.disabled) return false;
    const current = this.getCurrent();
    let ops;
    try { ops = diffOps(this.committed, current); } catch (e) { return this._resync(`that edit cannot be saved (${e.message})`, current); }
    if (!ops.length) return false;
    this._emit('saving');
    try {
      const inverse = await this._send(ops);
      this._record(inverse);
      // Someone else edited meanwhile: show the merged result, keeping what was typed since this was sent. Otherwise the page is already right.
      const kept = this.rebased ? this._load(this._last.canvas, current) : ((this.committed = current), true);
      this._emit(kept === true ? 'saved' : 'rejected', kept === true ? null : LOST);
      return true;
    } catch (e) {
      if (e.applied) { // a later chunk failed: the earlier ones are on the server, so they get their undo step and the baseline moves up
        this._record(e.applied.inverse);
        try { this.committed = applyChunked(this.committed, ops.slice(0, e.applied.count)); } catch { /* the resync below replaces the page */ }
      }
      return this._fail(e, current);
    }
  }
  _record(inverse) {
    this.undoStack.push(inverse); if (this.undoStack.length > HISTORY_LIMIT) this.undoStack.shift();
    this.redoStack = [];
  }

  /** Sends `ops` (in chunks of the server's batch cap); resolves to the ops that undo them all, in the order to apply them. */
  async _send(ops) {
    let inverse = [];
    for (let i = 0; i < ops.length; i += CANVAS_OPS_MAX) {
      let body;
      try { body = await this._post(ops.slice(i, i + CANVAS_OPS_MAX)); } catch (e) {
        if (i > 0) e.applied = { inverse, count: i }; // the first `i` ops are on the server already
        throw e;
      }
      inverse = body.inverse.concat(inverse);
      this._last = body;
    }
    return inverse;
  }
  async _post(ops) {
    for (let attempt = 0; ; attempt++) {
      let res;
      try { res = await this.transport.post(this.version, ops); } catch (e) { throw new OpsFailed(`could not reach the server: ${e?.message ?? e}`); }
      if (res.status === 200 && Array.isArray(res.body?.inverse) && Number.isInteger(res.body.canvas?.version)) { this.version = res.body.canvas.version; return res.body; }
      if (res.status === 404) throw new OpsDisabled();
      if (res.status === 400 || res.status === 413) throw new OpsRejected(errorText(res, 'the server refused the edit'));
      if (res.status !== 409) throw new OpsFailed(errorText(res, 'the server could not apply the edit'));
      if (attempt >= MAX_RETRIES) throw new OpsFailed('the canvas keeps changing elsewhere; try again');
      // Stale base: take the server's version number and retry the same ops on it (they address nodes by id).
      const theirs = await this._fetch();
      this.version = theirs.version;
      this.rebased = true; // kept until `_load` shows the server's scene, even when this retry (or a later flush) fails first
    }
  }
  async _fetch() {
    let res;
    try { res = await this.transport.fetch(); } catch (e) { throw new OpsFailed(`could not reach the server: ${e?.message ?? e}`); }
    if (res.status !== 200 || !Number.isInteger(res.body?.version) || !res.body?.scene) throw new OpsFailed(errorText(res, 'could not reload the canvas'));
    return res.body;
  }

  /**
   * Puts the page on the server's scene (after a refusal, a stale undo or a rebase). `base` is the page's list when the request was
   * sent: what was edited since is re-applied on top and sent next. Returns true, or false when that edit no longer fits (a node it
   * names is gone), in which case the caller says so.
   */
  _load(canvas, base) {
    this.rebased = false; // consumed: the page now shows the server's scene
    let mine = [];
    if (base) { try { mine = diffOps(base, this.getCurrent()); } catch { mine = null; } }
    this.onScene(canvas.scene.nodes, canvas.version, canvas.scene);
    this.version = canvas.version;
    this.committed = this.getCurrent();
    if (mine === null) return false;
    if (!mine.length) return true;
    try { this.onScene(applyChunked(this.committed, mine), canvas.version, canvas.scene); } catch { return false; }
    this.edited();
    return true;
  }
  async _resync(message, base) {
    let kept;
    try { kept = this._load(await this._fetch(), base); } catch (e) { return this._fail(e); }
    this._emit('rejected', kept ? message : `${message} ${LOST}`);
    return false;
  }
  async _fail(e, base) {
    if (e instanceof OpsDisabled) { this.disabled = true; this._emit('disabled', e.message); this.onDisabled?.(); return false; }
    if (e instanceof OpsRejected) return this._resync(e.message, base);
    this._emit('failed', e.message);
    return false;
  }

  undo() { return this._queue(() => this._step('undo')); }
  redo() { return this._queue(() => this._step('redo')); }
  async _step(what) {
    if (this.disabled) return false;
    if (this.timer) { clearTimeout(this.timer); this.timer = null; await this._flush(); }
    // Picked after the flush: a new edit replaces the redo stack, so a stale redo entry must not be popped.
    const [from, to] = what === 'undo' ? [this.undoStack, this.redoStack] : [this.redoStack, this.undoStack];
    const entry = from.pop();
    if (!entry) return false;
    this._emit('saving');
    const base = this.committed; // not the page: an edit made during the flush above is not on the server yet and must be re-applied
    try {
      const inverse = await this._send(entry);
      to.push(inverse);
      const kept = this._load(this._last.canvas, base);
      this._emit(kept ? 'saved' : 'rejected', kept ? null : LOST);
      return true;
    } catch (e) {
      let rest = entry;
      if (e.applied) { to.push(e.applied.inverse); rest = entry.slice(e.applied.count); } // part of the step is done: that part is redoable
      if (e instanceof OpsFailed || e instanceof OpsDisabled) from.push(rest); // the rest was not applied: try again later
      if (e instanceof OpsRejected) { // that step no longer fits (a node it names is gone): the rest is dropped
        await this._resync(`Could not ${what}: ${e.message}`, base);
        return false;
      }
      return this._fail(e, base);
    }
  }
}
