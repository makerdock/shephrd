// The canvas editor: viewport (pan, zoom), tools (select, frame, text, image), selection, keyboard, clipboard and drops.
// It owns a Scene and draws it; `host` is told about changes (`onChange`, `onSelection`, `onCopy`, `onError`).
import { Scene } from './scene.js';
import { INK, INK_DARK } from './adapter.js';

export const MIN_ZOOM = 0.02, MAX_ZOOM = 64;
const DRAG_SLOP = 3; // screen px before a press becomes a drag
const MAX_IMAGE_SIDE = 2048; // larger images are scaled down on import to keep the scene small
const clamp = (v, a, b) => Math.max(a, Math.min(b, v));
// Chrome colours (the app palette, as index.html's CSS variables).
export const PALETTES = {
  light: { accent: '#1B7B80', onAccent: '#FFFFFF', faint: '#6F7A7B', text: '#5F6A6B' },
  dark: { accent: '#85CED1', onAccent: '#06181A', faint: '#6F7B7C', text: '#94A0A1' },
};

export class Editor {
  constructor(canvas, ui, host, engine) {
    this.canvas = canvas; this.ctx = ui.overlay.getContext('2d');
    this.ui = ui; this.host = host; this.engine = engine;
    this.scene = new Scene({ invalidate: (ids) => this.engine.invalidate(ids), looseTextColor: () => (this.theme === 'dark' ? INK_DARK : INK) });
    this.view = { x: 0, y: 0, z: 1 };
    this.selection = new Set();
    this.tool = 'select';
    this.theme = 'light';
    this.hover = null;
    this.drag = null; // the gesture in progress
    this.space = false;
    this.editing = null; // { id, base, created }
    this.pointers = new Map();
    this.loaded = false;
    this.asked = new Set(); // asset hashes the host was asked for (once per load)
    this.dirty = true;
    this.engine.onFonts = () => { if (!this.editing) { this.scene.relayout(); } this.redraw(); };
    this.bind();
    new ResizeObserver(() => this.resize()).observe(canvas.parentElement);
    this.resize();
  }

  // --- drawing --------------------------------------------------------------------------------------------------
    /** Schedules one frame. A hidden page (a window that is occluded, minimised or not yet shown) gets no animation frames from WebKit, so a timer draws it instead: the canvas is current when the window appears and a snapshot is never blank. */
  redraw() {
    if (this.dirty) return;
    this.dirty = true;
    requestAnimationFrame(() => { if (this.dirty) this.draw(); });
    if (document.hidden) setTimeout(() => { if (this.dirty) this.draw(); }, 50);
  }
  resize() {
    const r = this.canvas.parentElement.getBoundingClientRect();
    const dpr = window.devicePixelRatio || 1;
    this.w = Math.max(1, Math.round(r.width)); this.h = Math.max(1, Math.round(r.height));
    for (const c of [this.canvas, this.ui.overlay]) { c.width = Math.round(this.w * dpr); c.height = Math.round(this.h * dpr); c.style.width = this.w + 'px'; c.style.height = this.h + 'px'; }
    this.dpr = dpr;
    this.engine.resize(this.w, this.h, dpr);
    this.dirty = false; this.redraw();
  }
  toWorld(sx, sy) { return { x: (sx - this.view.x) / this.view.z, y: (sy - this.view.y) / this.view.z }; }
  toScreen(wx, wy) { return { x: wx * this.view.z + this.view.x, y: wy * this.view.z + this.view.y }; }

  draw() {
    this.dirty = false;
    this.frames = (this.frames || 0) + 1; // read by the Mac real-page test: a frame has been drawn
    this.engine.draw(this.scene.graph, this.scene.page, this.view, this.editing?.id);
    this.ctx.setTransform(this.dpr, 0, 0, this.dpr, 0, 0);
    this.ctx.clearRect(0, 0, this.w, this.h);
    this.drawOverlay();
    this.ui.onView?.(this.view.z, this.scene.size === 0);
    this.wantAssets();
  }

  drawOverlay() {
    const { ctx, scene } = this;
    const palette = PALETTES[this.theme];
    const stroke = (id, color, w) => {
      const r = scene.rect(id); if (!r) return;
      const a = this.toScreen(r.x, r.y);
      ctx.strokeStyle = color; ctx.lineWidth = w;
      ctx.strokeRect(Math.round(a.x) + 0.5, Math.round(a.y) + 0.5, Math.round(r.w * this.view.z), Math.round(r.h * this.view.z));
    };
    if (this.hover && !this.selection.has(this.hover) && !this.drag) stroke(this.hover, palette.accent, 1);
    for (const id of this.selection) stroke(id, palette.accent, 1.5);
    if (this.drag?.target) stroke(this.drag.target, palette.accent, 2);
    const b = scene.bounds([...this.selection]);
    if (b && !this.editing) {
      if (this.selection.size > 1) {
        const a = this.toScreen(b.x, b.y);
        ctx.setLineDash([4, 3]); ctx.strokeStyle = palette.accent; ctx.lineWidth = 1;
        ctx.strokeRect(Math.round(a.x) + 0.5, Math.round(a.y) + 0.5, Math.round(b.w * this.view.z), Math.round(b.h * this.view.z)); ctx.setLineDash([]);
      }
      const label = `${Math.round(b.w)} × ${Math.round(b.h)}${[...this.selection].every((id) => scene.fixed(id)) ? ' · Figma' : ''}`;
      ctx.font = '500 11px -apple-system, BlinkMacSystemFont, sans-serif'; ctx.textBaseline = 'middle'; ctx.textAlign = 'center';
      const tw = ctx.measureText(label).width + 12;
      const a = this.toScreen(b.x + b.w / 2, b.y + b.h);
      const px = clamp(a.x, tw / 2 + 4, this.w - tw / 2 - 4), py = clamp(a.y + 16, 14, this.h - 14);
      ctx.fillStyle = palette.accent; ctx.beginPath(); ctx.roundRect(px - tw / 2, py - 9, tw, 18, 9); ctx.fill();
      ctx.fillStyle = palette.onAccent; ctx.fillText(label, px, py + 0.5);
    }
    const d = this.drag;
    if (d && (d.kind === 'marquee' || d.kind === 'draw') && d.moved) {
      const a = this.toScreen(Math.min(d.x0, d.x1), Math.min(d.y0, d.y1)), z = this.view.z;
      const w = Math.abs(d.x1 - d.x0) * z, h = Math.abs(d.y1 - d.y0) * z;
      ctx.fillStyle = palette.accent + '1A'; ctx.fillRect(a.x, a.y, w, h);
      ctx.strokeStyle = palette.accent; ctx.lineWidth = 1; ctx.strokeRect(Math.round(a.x) + 0.5, Math.round(a.y) + 0.5, w, h);
    }
  }

  setTheme(t) {
    this.theme = t;
    this.engine.setTheme(t);
    for (const n of this.scene.roots) if (n.type === 'TEXT' && !n.props.color) this.scene.update(n.id, { props: {} }); // loose text follows the theme's ink
    this.redraw();
  }

  // --- view -----------------------------------------------------------------------------------------------------
  zoomAt(sx, sy, z) {
    const nz = clamp(z, MIN_ZOOM, MAX_ZOOM), k = nz / this.view.z;
    this.view.x = sx - (sx - this.view.x) * k; this.view.y = sy - (sy - this.view.y) * k; this.view.z = nz;
    this.redraw();
  }
  panBy(dx, dy) { this.view.x += dx; this.view.y += dy; this.redraw(); }
  /** Fits `ids` (default: everything) in the viewport, never zooming in past 100%. */
  fit(ids) {
    const b = this.scene.bounds(ids && ids.length ? ids : this.scene.roots.map((n) => n.id));
    if (!b) { this.view = { x: this.w / 2, y: this.h / 2, z: 1 }; this.redraw(); return; }
    const m = 72;
    const z = clamp(Math.min((this.w - 2 * m) / Math.max(b.w, 1), (this.h - 2 * m) / Math.max(b.h, 1), 1), MIN_ZOOM, MAX_ZOOM);
    this.view = { z, x: this.w / 2 - (b.x + b.w / 2) * z, y: this.h / 2 - (b.y + b.h / 2) * z };
    this.redraw();
  }
  viewCenter() { return this.toWorld(this.w / 2, this.h / 2); }
  /** Selects a node and brings it into view (the file panel's click, an agent's chip). False when there is no such node. */
  reveal(id) {
    if (typeof id !== 'string' || !this.scene.has(id)) return false;
    this.setSelection([id]); this.fit([id]);
    return true;
  }

  // --- Figma images: the scene names them by hash, the host delivers the bytes (only for what is near the viewport) ---------
  wantAssets() {
    if (!this.host.onAssets || this._want) return;
    this._want = setTimeout(() => { this._want = null; this.requestAssets(); }, 120);
  }
  requestAssets() {
    const s = this.scene;
    if (this._assetRev !== s.rev) { this._assetList = s.assetNodes(); this._assetRev = s.rev; }
    if (!this._assetList.length) return;
    const v = this.view, m = Math.max(this.w, this.h) / 2;
    const x0 = (-m - v.x) / v.z, y0 = (-m - v.y) / v.z, x1 = (this.w + m - v.x) / v.z, y1 = (this.h + m - v.y) / v.z;
    const want = [];
    for (const [id, hash] of this._assetList) {
      if (s.assets.has(hash) || this.asked.has(hash)) continue;
      const r = s.rect(id);
      if (!r || r.x > x1 || r.y > y1 || r.x + r.w < x0 || r.y + r.h < y0) continue;
      this.asked.add(hash); want.push(hash);
      if (want.length >= 50) break;
    }
    if (want.length) this.host.onAssets(want);
    if (want.length >= 50) this.wantAssets();
  }
  /** The host's answer to an asset request: the image bytes for `hash`. */
  setAsset(hash, bytes) {
    if (!this.scene.setAsset(hash, bytes)) return false;
    this.redraw();
    return true;
  }

  // --- scene changes ---------------------------------------------------------------------------------------------
  load(parsed, { keepView = false, figma = false } = {}) {
    this.cancelEdit(); this.drag = null;
    this.scene.reset(parsed.nodes, { figma });
    this.asked.clear();
    for (const id of [...this.selection]) if (!this.scene.get(id)) this.selection.delete(id);
    if (!keepView && !this.loaded) this.fit();
    this.loaded = true;
    this.hover = null;
    this.emitSelection(); this.redraw();
  }
  changed() { this.host.onChange?.(); this.redraw(); }
  setSelection(ids) {
    const next = new Set(ids);
    if (next.size === this.selection.size && [...next].every((i) => this.selection.has(i))) return;
    this.selection = next; this.emitSelection(); this.redraw();
  }
  emitSelection() { this.host.onSelection?.([...this.selection]); this.ui.onSelection?.(this.selection.size); }
  setTool(t) {
    if (this.editing) this.endEdit(true);
    this.tool = t; this.ui.onTool?.(t); this.updateCursor();
  }
  updateCursor() {
    const d = this.drag;
    this.canvas.style.cursor = d?.kind === 'pan' ? 'grabbing' : this.space || this.tool === 'hand' ? 'grab' : this.tool === 'select' ? '' : this.tool === 'text' ? 'text' : 'crosshair';
  }
  // With edit ops (host.ops), the host owns history: it applies the server's inverse ops and reloads the scene.
  undo() { this.endEdit(true); if (this.host.ops) return void this.host.ops.undo(); if (this.scene.undo()) { this.afterHistory(); } }
  redo() { this.endEdit(true); if (this.host.ops) return void this.host.ops.redo(); if (this.scene.redo()) { this.afterHistory(); } }
  afterHistory() {
    for (const id of [...this.selection]) if (!this.scene.get(id)) this.selection.delete(id);
    this.emitSelection(); this.changed();
  }
  /** Deletes the selection except Figma nodes (read-only: the next Update would bring them back). */
  remove() {
    const ids = [...this.selection].filter((id) => !this.scene.fixed(id));
    if (!ids.length) return;
    const base = this.scene.begin();
    this.scene.remove(ids); this.scene.commit(base);
    this.selection = new Set([...this.selection].filter((id) => this.scene.has(id))); this.hover = null; this.emitSelection(); this.changed();
  }
  nudge(dx, dy) {
    if (![...this.selection].some((id) => !this.scene.fixed(id))) return;
    const base = this.scene.begin();
    // Repeated nudges within a second merge into one undo step.
    const now = performance.now(), n = this._nudge;
    if (n && now - n.t < 900 && this.scene.list === n.after) {
      this.scene.move([...this.selection], dx, dy);
      this.scene.past.pop(); this.scene.commit(n.base);
      this._nudge = { t: now, base: n.base, after: this.scene.list };
    } else {
      this.scene.move([...this.selection], dx, dy);
      this.scene.commit(base);
      this._nudge = { t: now, base, after: this.scene.list };
    }
    this.changed();
  }

  // --- creating nodes ---------------------------------------------------------------------------------------------
  uniqueName(prefix) {
    const used = new Set(this.scene.list.map((n) => n.name));
    for (let i = 1; ; i++) if (!used.has(`${prefix} ${i}`)) return `${prefix} ${i}`;
  }
  /** Adds `partial` at canvas point (wx, wy) inside the frame under it (if any). */
  addAt(partial, wx, wy) {
    const parentId = partial.type === 'FRAME' && !partial.nest ? null : this.scene.frameAt(wx, wy);
    const o = parentId === null ? { x: 0, y: 0 } : this.scene.rect(parentId);
    return this.scene.add({ ...partial, parentId, x: wx - o.x, y: wy - o.y });
  }
  /** Inserts an image (data URL) centred at (wx, wy), or the viewport centre. */
  async addImage(src, name, at) {
    let img;
    try { img = await decodeImage(src); } catch { this.host.onError?.('Could not read that image'); return null; }
    const s = Math.min(1, 640 / Math.max(img.w, img.h)), w = Math.max(1, Math.round(img.w * s)), h = Math.max(1, Math.round(img.h * s));
    const c = at || this.viewCenter();
    const base = this.scene.begin();
    const n = this.addAt({ type: 'IMAGE', name: name || this.uniqueName('Image'), w, h, props: { src: img.url, fit: 'cover' } }, c.x - w / 2, c.y - h / 2);
    this.scene.commit(base);
    this.setSelection([n.id]); this.setTool('select'); this.changed();
    return n;
  }
  async addImageFile(file, at) {
    if (!/^image\/(png|jpe?g|gif|webp|svg\+xml)$/.test(file.type)) { this.host.onError?.(`Unsupported image type ${file.type || 'unknown'}`); return; }
    try {
      const url = await readFile(file);
      await this.addImage(await shrinkImage(url, file.type), file.name.replace(/\.[^.]+$/, ''), at);
    } catch { this.host.onError?.('Could not read that image'); }
  }
  addTextBlock(text, at) {
    const c = at || this.viewCenter();
    const base = this.scene.begin();
    const n = this.addAt({ type: 'TEXT', name: this.uniqueName('Text'), w: 0, h: 0, props: { text, fontSize: 16, autoW: true } }, c.x, c.y);
    this.scene.commit(base);
    this.setSelection([n.id]); this.changed();
  }
  /** Swift → page paste: { html?, svg?, png? } (png: base64). */
  paste({ html, svg, png }) {
    if (typeof png === 'string' && png) return this.addImage(png.startsWith('data:') ? png : 'data:image/png;base64,' + png, 'Pasted image').then((n) => !!n);
    if (typeof svg === 'string' && svg.trim().startsWith('<')) return this.addImage('data:image/svg+xml;base64,' + btoa(unescape(encodeURIComponent(svg))), 'Pasted SVG').then((n) => !!n);
    if (typeof html === 'string' && html) {
      const text = new DOMParser().parseFromString(html, 'text/html').body.textContent?.trim();
      if (text) { this.addTextBlock(text.slice(0, 20000)); return Promise.resolve(true); }
    }
    return Promise.resolve(false);
  }

  // --- text editing -----------------------------------------------------------------------------------------------
  beginEdit(id, created) {
    const n = this.scene.get(id); if (!n || n.type !== 'TEXT') return;
    this.editing = { id, created, base: created ? created.base : this.scene.begin() };
    const ta = this.ui.editor;
    ta.value = n.props.text || '';
    ta.hidden = false;
    this.placeEditor();
    this.setSelection([id]);
    ta.focus({ preventScroll: true });
    ta.setSelectionRange(ta.value.length, ta.value.length);
    this.redraw();
  }
  placeEditor() {
    const e = this.editing; if (!e) return;
    const n = this.scene.get(e.id); if (!n) return;
    const r = this.scene.rect(n.id), a = this.toScreen(r.x, r.y), z = this.view.z, ta = this.ui.editor, size = n.props.fontSize || 16;
    ta.style.left = a.x + 'px'; ta.style.top = a.y + 'px';
    ta.style.width = Math.max(n.props.autoW ? 24 : n.w, 24) * z + 'px';
    ta.style.height = Math.max(n.h, size * 1.3) * z + 'px';
    ta.style.font = `${n.props.fontWeight || 400} ${size * z}px/${n.props.lineHeight > 0 ? n.props.lineHeight : 1.21} Inter, sans-serif`;
    ta.style.textAlign = n.props.align || 'left';
    ta.style.color = n.props.color || (n.parentId !== null ? INK : this.theme === 'dark' ? INK_DARK : INK);
    ta.style.whiteSpace = n.props.autoW ? 'pre' : 'pre-wrap';
  }
  onEditInput() {
    const e = this.editing; if (!e) return;
    this.scene.update(e.id, { props: { text: this.ui.editor.value } });
    this.placeEditor(); this.redraw();
  }
  /** Ends editing; `keep` false throws the edit away. An empty text node is removed. */
  endEdit(keep) {
    const e = this.editing; if (!e) return;
    this.editing = null; this.ui.editor.hidden = true;
    const n = this.scene.get(e.id);
    if (!keep || !n || !String(n.props.text || '').trim()) {
      this.scene.restore(e.base); // back to before the edit (a node made for it disappears)
      this.selection.delete(e.id); this.emitSelection();
    } else this.scene.commit(e.base);
    this.changed();
    this.canvas.focus({ preventScroll: true });
  }
  cancelEdit() { if (this.editing) { const e = this.editing; this.editing = null; this.ui.editor.hidden = true; this.scene.restore(e.base); } }

  // --- export -----------------------------------------------------------------------------------------------------
  /** The selection as top-level nodes in z-order. */
  selectionTops() {
    const order = new Map(this.scene.list.map((n, i) => [n.id, i]));
    return this.scene.topLevel([...this.selection]).filter((id) => this.scene.get(id).props.visible !== false).sort((a, b) => order.get(a) - order.get(b));
  }
  selectionSvg() {
    const tops = this.selectionTops();
    return tops.length ? this.engine.svg(this.scene.graph, this.scene.page, tops) : null;
  }
  /** Base64 PNG of the selection at 2x (capped at 4096 px), or null. */
  async selectionPng() {
    const tops = this.selectionTops();
    const b = this.scene.bounds(tops); if (!b) return null;
    const bytes = await this.engine.png(this.scene.graph, this.scene.page, tops, Math.min(2, 4096 / Math.max(b.w, b.h, 1)));
    if (!bytes) return null;
    let bin = '';
    for (let i = 0; i < bytes.length; i += 0x8000) bin += String.fromCharCode(...bytes.subarray(i, i + 0x8000));
    return btoa(bin);
  }
  async copySelection() {
    const svg = this.selectionSvg(); if (!svg) return false;
    let png = null;
    try { png = await this.selectionPng(); } catch { /* the SVG still goes */ }
    this.host.onCopy?.(svg, png);
    return true;
  }

  // --- input --------------------------------------------------------------------------------------------------
  bind() {
    const c = this.canvas;
    c.tabIndex = 0;
    c.addEventListener('pointerdown', (e) => this.onDown(e));
    c.addEventListener('pointermove', (e) => this.onMove(e));
    c.addEventListener('pointerup', (e) => this.onUp(e));
    c.addEventListener('pointercancel', (e) => this.onUp(e));
    c.addEventListener('pointerleave', () => { if (this.hover) { this.hover = null; this.redraw(); } });
    c.addEventListener('dblclick', (e) => this.onDouble(e));
    c.addEventListener('wheel', (e) => this.onWheel(e), { passive: false });
    c.addEventListener('contextmenu', (e) => e.preventDefault());
    // Safari/WebKit reports a trackpad pinch as gesture events, not ctrl+wheel.
    let g0 = 1;
    c.addEventListener('gesturestart', (e) => { e.preventDefault(); g0 = this.view.z; });
    c.addEventListener('gesturechange', (e) => { e.preventDefault(); const r = c.getBoundingClientRect(); this.zoomAt(e.clientX - r.left, e.clientY - r.top, g0 * e.scale); });
    c.addEventListener('gestureend', (e) => e.preventDefault());
    window.addEventListener('keydown', (e) => this.onKey(e));
    window.addEventListener('keyup', (e) => { if (e.key === ' ' && this.space) { this.space = false; this.updateCursor(); } });
    window.addEventListener('blur', () => { this.space = false; this.updateCursor(); });
    document.addEventListener('copy', (e) => this.onClipboard(e, 'copy'));
    document.addEventListener('cut', (e) => this.onClipboard(e, 'cut'));
    document.addEventListener('paste', (e) => this.onPaste(e));
    const wrap = c.parentElement;
    wrap.addEventListener('dragover', (e) => { if ([...(e.dataTransfer?.types || [])].includes('Files')) { e.preventDefault(); wrap.classList.add('dropping'); } });
    wrap.addEventListener('dragleave', (e) => { if (e.target === wrap || !wrap.contains(e.relatedTarget)) wrap.classList.remove('dropping'); });
    wrap.addEventListener('drop', (e) => {
      wrap.classList.remove('dropping');
      const files = [...(e.dataTransfer?.files || [])].filter((f) => f.type.startsWith('image/'));
      if (!files.length) return;
      e.preventDefault();
      const r = c.getBoundingClientRect();
      const w = this.toWorld(e.clientX - r.left, e.clientY - r.top);
      files.forEach((f, i) => this.addImageFile(f, { x: w.x + i * 24, y: w.y + i * 24 }));
    });
    this.ui.editor.addEventListener('input', () => this.onEditInput());
    this.ui.editor.addEventListener('keydown', (e) => {
      e.stopPropagation();
      if (e.key === 'Escape') { e.preventDefault(); this.endEdit(true); }
      else if (e.key === 'Enter' && (e.metaKey || e.ctrlKey)) { e.preventDefault(); this.endEdit(true); }
    });
    this.ui.editor.addEventListener('blur', () => { if (this.editing) this.endEdit(true); });
  }

  local(e) { const r = this.canvas.getBoundingClientRect(); return { x: e.clientX - r.left, y: e.clientY - r.top }; }

  frameLabelAt(sx, sy) {
    if (this.view.z <= 0.1) return null;
    const roots = this.scene.roots;
    for (let i = roots.length - 1; i >= 0; i--) {
      const n = roots[i];
      if (n.type !== 'FRAME') continue;
      const a = this.toScreen(n.x, n.y);
      if (sy >= a.y - 20 && sy < a.y && sx >= a.x && sx <= a.x + Math.min(n.w * this.view.z, 160)) return n.id;
    }
    return null;
  }
  pick(sx, sy) { const w = this.toWorld(sx, sy); return this.frameLabelAt(sx, sy) ?? this.scene.hit(w.x, w.y); }

  onDown(e) {
    this.canvas.focus({ preventScroll: true });
    if (this.editing) this.endEdit(true);
    const p = this.local(e);
    this.pointers.set(e.pointerId, p);
    this.canvas.setPointerCapture(e.pointerId);
    if (this.pointers.size === 2) { // two touches: pinch and pan
      this.drag = null;
      const [a, b] = [...this.pointers.values()];
      this.drag = { kind: 'pinch', d: Math.hypot(a.x - b.x, a.y - b.y) || 1, mx: (a.x + b.x) / 2, my: (a.y + b.y) / 2, z: this.view.z };
      this.updateCursor(); return;
    }
    if (this.pointers.size > 2) return;
    if (e.button === 1 || e.button === 2 || this.space || (this.tool === 'hand' && e.button === 0)) { this.drag = { kind: 'pan', sx: p.x, sy: p.y, vx: this.view.x, vy: this.view.y, moved: true }; this.updateCursor(); return; }
    if (e.button !== 0) return;
    const w = this.toWorld(p.x, p.y);
    if (this.tool === 'select') {
      const id = this.pick(p.x, p.y);
      if (id) {
        if (e.shiftKey) {
          const s = new Set(this.selection);
          if (s.has(id)) { s.delete(id); this.setSelection(s); this.drag = null; return; }
          s.add(id); this.setSelection(s);
        } else if (!this.selection.has(id)) this.setSelection([id]);
        this.drag = { kind: 'move', sx: p.x, sy: p.y, x0: w.x, y0: w.y, base: this.scene.begin(), moved: false, target: null };
      } else {
        if (!e.shiftKey) this.setSelection([]);
        this.drag = { kind: 'marquee', sx: p.x, sy: p.y, x0: w.x, y0: w.y, x1: w.x, y1: w.y, moved: false, keep: e.shiftKey ? new Set(this.selection) : new Set() };
      }
    } else {
      this.drag = { kind: 'draw', tool: this.tool, sx: p.x, sy: p.y, x0: w.x, y0: w.y, x1: w.x, y1: w.y, moved: false };
    }
    this.updateCursor();
  }

  onMove(e) {
    const p = this.local(e);
    if (this.pointers.has(e.pointerId)) this.pointers.set(e.pointerId, p);
    const d = this.drag;
    if (!d) {
      if (this.tool === 'select' && !this.space) { const h = this.pick(p.x, p.y); if (h !== this.hover) { this.hover = h; this.redraw(); } }
      return;
    }
    if (d.kind === 'pinch') {
      if (this.pointers.size < 2) return;
      const [a, b] = [...this.pointers.values()];
      const dist = Math.hypot(a.x - b.x, a.y - b.y) || 1, mx = (a.x + b.x) / 2, my = (a.y + b.y) / 2;
      this.view.x += mx - d.mx; this.view.y += my - d.my; d.mx = mx; d.my = my; // pan with the midpoint, zoom about it
      this.zoomAt(mx, my, d.z * dist / d.d);
      return;
    }
    if (d.kind === 'pan') { this.view.x = d.vx + p.x - d.sx; this.view.y = d.vy + p.y - d.sy; this.redraw(); return; }
    if (!d.moved && Math.hypot(p.x - d.sx, p.y - d.sy) < DRAG_SLOP) return;
    d.moved = true;
    const w = this.toWorld(p.x, p.y);
    if (d.kind === 'move') {
      let dx = w.x - d.x0, dy = w.y - d.y0;
      if (e.shiftKey) { if (Math.abs(dx) > Math.abs(dy)) dy = 0; else dx = 0; }
      const ids = [...this.selection];
      if (!d.starts) { // what a drag moves, from where: a node an auto-layout parent positions stays put
        d.starts = new Map();
        for (const id of this.scene.topLevel(ids)) {
          if (this.scene.fixed(id)) continue;
          const n = this.scene.get(id), par = n.parentId === null ? null : this.scene.get(n.parentId);
          if (par && par.type === 'FRAME' && par.props.layout && (par.props.layout.mode === 'HORIZONTAL' || par.props.layout.mode === 'VERTICAL') && !n.props.absolute) continue;
          d.starts.set(id, { x: n.x, y: n.y });
        }
      }
      this.scene.setPositions(d.starts, dx, dy);
      d.target = this.dropTarget(ids, w);
      this.redraw();
    } else if (d.kind === 'marquee') {
      d.x1 = w.x; d.y1 = w.y;
      const ids = this.scene.marquee(Math.min(d.x0, d.x1), Math.min(d.y0, d.y1), Math.abs(d.x1 - d.x0), Math.abs(d.y1 - d.y0));
      this.setSelection([...d.keep, ...ids]); this.redraw();
    } else if (d.kind === 'draw') { d.x1 = w.x; d.y1 = w.y; this.redraw(); }
  }

  /** The frame a dragged set would drop into (null: stay where they are). Frames never re-nest by dragging. */
  dropTarget(ids, w) {
    const tops = this.scene.topLevel(ids).filter((id) => !this.scene.fixed(id));
    if (!tops.length || tops.some((id) => this.scene.get(id).type === 'FRAME')) return null;
    const into = this.scene.frameAt(w.x, w.y, this.scene.withDescendants(tops));
    return tops.every((id) => this.scene.get(id).parentId === into) ? null : into ?? 'root';
  }

  onUp(e) {
    this.pointers.delete(e.pointerId);
    const d = this.drag;
    if (!d) return;
    if (d.kind === 'pinch') { if (this.pointers.size < 2) this.drag = null; this.updateCursor(); return; }
    this.drag = null;
    const p = this.local(e), w = this.toWorld(p.x, p.y);
    if (d.kind === 'move' && d.moved) {
      const tops = this.scene.topLevel([...this.selection]);
      if (d.target) this.scene.reparent(tops, d.target === 'root' ? null : d.target);
      if (this.scene.commit(d.base)) this.changed(); // a drag of Figma nodes alone changes nothing
    } else if (d.kind === 'draw') this.finishDraw(d, w);
    this.updateCursor(); this.redraw();
  }

  finishDraw(d, w) {
    const x = Math.min(d.x0, w.x), y = Math.min(d.y0, w.y), dw = Math.abs(w.x - d.x0), dh = Math.abs(w.y - d.y0);
    const tiny = !d.moved || dw * this.view.z < 4 || dh * this.view.z < 4;
    if (d.tool === 'frame') {
      const base = this.scene.begin();
      const n = this.addAt({ type: 'FRAME', name: this.uniqueName('Frame'), w: tiny ? 240 : dw, h: tiny ? 160 : dh, props: { fill: '#FFFFFF' } }, tiny ? d.x0 : x, tiny ? d.y0 : y);
      this.scene.commit(base);
      this.setSelection([n.id]); this.setTool('select'); this.changed();
    } else if (d.tool === 'text') {
      const base = this.scene.begin();
      const n = this.addAt({ type: 'TEXT', name: this.uniqueName('Text'), w: tiny ? 0 : dw, h: 0, props: { text: '', fontSize: 16, autoW: tiny } }, tiny ? d.x0 : x, tiny ? d.y0 : y);
      this.setTool('select');
      this.beginEdit(n.id, { base });
    } else if (d.tool === 'image') this.ui.pickImage?.();
  }

  onDouble(e) {
    if (this.tool !== 'select') return;
    const p = this.local(e), id = this.pick(p.x, p.y), n = id && this.scene.get(id);
    if (n && n.type === 'TEXT' && !this.scene.fixed(id)) this.beginEdit(id, null);
  }

  onWheel(e) {
    e.preventDefault();
    const p = this.local(e);
    const k = e.deltaMode === 1 ? 16 : e.deltaMode === 2 ? this.h : 1;
    const dx = e.deltaX * k, dy = e.deltaY * k;
    if (e.ctrlKey || e.metaKey) this.zoomAt(p.x, p.y, this.view.z * Math.exp(-dy * (e.ctrlKey ? 0.01 : 0.0025))); // pinch (ctrl) and ⌘-scroll, about the cursor
    else this.panBy(-dx, -dy); // two-finger scroll
    if (this.editing) this.placeEditor();
  }

  onKey(e) {
    if (e.target === this.ui.editor) return;
    if (e.target instanceof HTMLElement && /^(INPUT|TEXTAREA|SELECT)$/.test(e.target.tagName)) return;
    const mod = e.metaKey || e.ctrlKey, k = e.key.toLowerCase();
    if (e.key === ' ') { e.preventDefault(); if (!this.space) { this.space = true; this.updateCursor(); } return; }
    if (mod) {
      if (k === 'z') { e.preventDefault(); e.shiftKey ? this.redo() : this.undo(); }
      else if (k === 'a') { e.preventDefault(); this.setSelection(this.scene.roots.filter((n) => n.props.locked !== true && n.props.visible !== false).map((n) => n.id)); }
      else if (k === '0') { e.preventDefault(); this.zoomAt(this.w / 2, this.h / 2, 1); }
      else if (k === '1' || (e.shiftKey && k === '!')) { e.preventDefault(); this.fit(); }
      else if (k === '=' || k === '+') { e.preventDefault(); this.zoomAt(this.w / 2, this.h / 2, this.view.z * 1.25); }
      else if (k === '-') { e.preventDefault(); this.zoomAt(this.w / 2, this.h / 2, this.view.z / 1.25); }
      return;
    }
    if (e.key === 'Escape') { if (this.drag) { this.cancelDrag(); } else if (this.tool !== 'select') this.setTool('select'); else this.setSelection([]); return; }
    if (e.key === 'Delete' || e.key === 'Backspace') { e.preventDefault(); this.remove(); return; }
    if (e.key.startsWith('Arrow')) {
      e.preventDefault();
      const s = e.shiftKey ? 10 : 1;
      this.nudge(e.key === 'ArrowLeft' ? -s : e.key === 'ArrowRight' ? s : 0, e.key === 'ArrowUp' ? -s : e.key === 'ArrowDown' ? s : 0);
      return;
    }
    if (e.shiftKey && e.key === '1') { this.fit(); return; }
    if (e.shiftKey && e.key === '2') { this.fit([...this.selection]); return; }
    if (k === 'v') this.setTool('select');
    else if (k === 'f') this.setTool('frame');
    else if (k === 'h') this.setTool('hand');
    else if (k === 't') this.setTool('text');
    else if (k === 'i') { this.setTool('image'); this.ui.pickImage?.(); }
    else if (k === 'enter' && this.selection.size === 1) { const n = this.scene.get([...this.selection][0]); if (n?.type === 'TEXT' && !this.scene.fixed(n.id)) { e.preventDefault(); this.beginEdit(n.id, null); } }
  }
  cancelDrag() {
    const d = this.drag; this.drag = null;
    if (d?.kind === 'move' && d.moved) this.scene.restore(d.base);
    this.updateCursor(); this.redraw();
  }

  onClipboard(e, kind) {
    if (this.editing || e.target === this.ui.editor || !this.selection.size) return;
    e.preventDefault();
    this.copySelection().then(() => { if (kind === 'cut') this.remove(); });
  }
  onPaste(e) {
    if (this.editing || e.target === this.ui.editor) return;
    const dt = e.clipboardData; if (!dt) return;
    const file = [...dt.files].find((f) => f.type.startsWith('image/'));
    if (file) { e.preventDefault(); this.addImageFile(file); return; }
    const svg = dt.getData('image/svg+xml') || (/^\s*<svg[\s>]/.test(dt.getData('text/plain')) ? dt.getData('text/plain') : '');
    const html = dt.getData('text/html'), text = dt.getData('text/plain');
    e.preventDefault();
    if (svg) this.paste({ svg });
    else if (text.trim()) this.addTextBlock(text.slice(0, 20000));
    else if (html) this.paste({ html });
  }
}

function readFile(file) {
  return new Promise((res, rej) => { const r = new FileReader(); r.onload = () => res(r.result); r.onerror = () => rej(r.error); r.readAsDataURL(file); });
}
/** Reads an image's size; anything but png/jpeg/gif/webp (an SVG) is rasterised to a PNG, which is what the renderer decodes. */
async function decodeImage(src) {
  const img = new Image();
  await new Promise((res, rej) => { img.onload = res; img.onerror = rej; img.src = src; });
  const w = img.naturalWidth || 200, h = img.naturalHeight || 200;
  if (/^data:image\/(png|jpeg|gif|webp);base64,/.test(src)) return { url: src, w, h };
  const k = Math.min(2, MAX_IMAGE_SIDE / Math.max(w, h)), c = document.createElement('canvas');
  c.width = Math.max(1, Math.round(w * k)); c.height = Math.max(1, Math.round(h * k));
  c.getContext('2d').drawImage(img, 0, 0, c.width, c.height);
  return { url: c.toDataURL('image/png'), w, h };
}
/** Scales a raster data URL down so its longest side is at most MAX_IMAGE_SIDE (SVG and small images pass through). */
async function shrinkImage(url, type) {
  if (type === 'image/svg+xml' || type === 'image/gif') return url;
  const img = new Image();
  await new Promise((res, rej) => { img.onload = res; img.onerror = rej; img.src = url; });
  const side = Math.max(img.naturalWidth, img.naturalHeight);
  if (side <= MAX_IMAGE_SIDE) return url;
  const s = MAX_IMAGE_SIDE / side, c = document.createElement('canvas');
  c.width = Math.round(img.naturalWidth * s); c.height = Math.round(img.naturalHeight * s);
  c.getContext('2d').drawImage(img, 0, 0, c.width, c.height);
  return type === 'image/jpeg' ? c.toDataURL('image/jpeg', 0.9) : c.toDataURL('image/png');
}
