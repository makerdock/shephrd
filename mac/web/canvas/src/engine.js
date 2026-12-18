// The OpenPencil renderer on the page's canvas: CanvasKit (Skia compiled to WebAssembly) drawing the SceneGraph on a WebGL
// surface (software surface if WebGL is unavailable). This module is loaded lazily (main.js `import()`s it), so the .wasm
// files are fetched only when the canvas first needs the renderer. File names are content-hashed by the build (`__ASSETS__`).
import { getCanvasKit, setCanvasKitLocator } from '@open-pencil/core/canvaskit';
import { fontManager } from '@open-pencil/core/text';
import { SkiaRenderer } from '@open-pencil/core/canvas';
import { headlessRenderNodes } from '@open-pencil/core/io/formats/raster';
import { renderNodesToSVG } from '@open-pencil/core/io/formats/svg';
import { stage } from './stage.js';
import { parseColor } from './adapter.js';

/* global __ASSETS__ */
const ASSETS = typeof __ASSETS__ === 'undefined' ? {} : __ASSETS__;
const located = (file) => ASSETS[file] || file;

export const PAGE_COLOR = { light: '#F7F9F9', dark: '#090C0D' };

export class Engine {
  static async create(canvas) {
    setCanvasKitLocator(located);
    fontManager.setBundledFontLocator(located);
    stage('engine: getCanvasKit');
    const ck = await getCanvasKit();
    stage('engine: canvaskit loaded');
    const e = new Engine(ck, canvas);
    stage(`engine: surface ${e.surfaceKind}`);
    await e.renderer.loadFonts(() => e.onFonts?.());
    stage('engine: fonts loaded');
    return e;
  }

  constructor(ck, canvas) {
    this.ck = ck;
    this.canvas = canvas;
    this.surface = this.makeSurface();
    if (!this.surface) throw new Error('CanvasKit could not make a surface');
    this.renderer = new SkiaRenderer(ck, this.surface);
    this.renderer.showRulers = false;
    this.version = 0;
    /** Set by the editor: a face a node needed has loaded, so text widths changed (relayout and redraw). */
    this.onFonts = null;
    this.setTheme('light');
  }
  makeSurface() {
    const gl = this.ck.MakeWebGLCanvasSurface(this.canvas);
    if (gl) { this.surfaceKind = 'webgl'; return gl; }
    this.surfaceKind = 'software';
    return this.ck.MakeSWCanvasSurface(this.canvas);
  }
  setTheme(theme) { this.renderer.pageColor = parseColor(PAGE_COLOR[theme] || PAGE_COLOR.light); this.invalidate(null); }

  /** The canvas element was resized (its `width`/`height` are already set in device pixels). */
  resize(cssW, cssH, dpr) {
    const s = this.makeSurface();
    if (s) this.renderer.replaceSurface(s, { sameContext: true });
    Object.assign(this.renderer, { dpr, viewportWidth: cssW, viewportHeight: cssH });
  }

  /** Marks pictures stale: node ids, or null for everything (a layout pass, a rebuilt graph). */
  invalidate(ids) {
    this.version++;
    const r = this.renderer;
    if (ids === null || ids === undefined) { r.nodePaths.clear(); r.invalidateAllPictures(); return; }
    for (const id of ids) r.invalidateNodePicture(id);
  }

  /** One frame: the graph's current page at `view` {x, y, z} (screen = world * z + pan). */
  draw(graph, pageId, view, editingTextId) {
    const r = this.renderer;
    Object.assign(r, { panX: view.x, panY: view.y, zoom: view.z, pageId, editingTextId: editingTextId ?? null });
    r.render(graph, new Set(), { editingTextId: editingTextId ?? undefined }, this.version);
  }

  /** PNG bytes of `ids` (each with its descendants), `scale` times their size. */
  png(graph, pageId, ids, scale) {
    return headlessRenderNodes(graph, pageId, ids, { scale, format: 'PNG', useAbsoluteBounds: true });
  }
  /** SVG markup of `ids`, or null. */
  svg(graph, pageId, ids) {
    return renderNodesToSVG(graph, pageId, ids, { xmlDeclaration: false, useAbsoluteBounds: true });
  }
}
