import { Worker, isMainThread, parentPort, workerData } from 'node:worker_threads';
import { Resvg } from '@resvg/resvg-js';
import type { CanvasNode, CanvasScene } from '@shephrd/shared';
import type { PngResult, RenderOpts } from './render.ts';

/**
 * The scene → SVG → PNG renderer (resvg). It is the interim engine: the final one reuses the OpenPencil WASM engine
 * (T2b) behind the same `renderPng` in `render.ts`; swapping means changing the one line there.
 *
 * Fidelity: frames, rects (corner radius, fill, stroke, opacity), text (single font size and colour, newline-split lines,
 * no wrapping, no rich runs), images from the asset store (stretched to the node box), vectors (one SVG path `d`). Not
 * drawn: gradients, shadows, blurs, blend modes, clipping, auto-layout, per-corner radii, text wrapping. Node
 * coordinates are taken as absolute scene coordinates. Text uses the server's system fonts, so glyphs are approximate.
 *
 * Nothing from a node reaches the SVG unchecked: colours and path data must match strict patterns, numbers are clamped,
 * text is control-stripped and XML-escaped, and images are the stored bytes (png/jpg/gif/webp, by hash) as data: URIs.
 * resvg runs in a worker thread that is terminated at `timeoutMs`.
 */

const num = (v: unknown, d: number, lo = -1e7, hi = 1e7) => (typeof v === 'number' && Number.isFinite(v) ? Math.min(hi, Math.max(lo, v)) : d);
const r2 = (n: number) => Math.round(n * 100) / 100;

const COLOR = /^(?:#[0-9a-fA-F]{3,8}|[a-zA-Z]{3,24}|rgba?\(\s*[\d.]+%?\s*(?:,\s*[\d.]+%?\s*){2,3}\))$/;
const color = (v: unknown, d: string): string => (typeof v === 'string' && COLOR.test(v) ? v : d);
const PATH_D = /^[MmLlHhVvCcSsQqTtAaZz0-9eE.,\s+-]*$/;
/** XML text/attribute escape, after dropping control characters. */
const esc = (s: string) =>
  s
    .replace(/[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f-\u009f\u2028-\u202e\u2066-\u2069]/g, '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&apos;');

const MIME: Record<string, string> = { png: 'image/png', jpg: 'image/jpeg', gif: 'image/gif', webp: 'image/webp' };

/** `nodeIds` and every descendant, in scene (z) order. Empty `nodeIds` = all nodes. Ids that don't exist are ignored here. */
export function subtree(scene: CanvasScene, nodeIds: readonly string[]): CanvasNode[] {
  if (!nodeIds.length) return scene.nodes;
  const keep = new Set(nodeIds);
  // Nodes may list a child before its parent, so close the set until nothing changes.
  for (let grew = true; grew; ) {
    grew = false;
    for (const n of scene.nodes) if (!keep.has(n.id) && n.parentId && keep.has(n.parentId)) keep.add(n.id), (grew = true);
  }
  return scene.nodes.filter((n) => keep.has(n.id));
}

export interface Svg {
  svg: string;
  width: number;
  height: number;
}

/** The scene part named by `nodeIds` as an SVG document, at most `maxDim` pixels on the long side. */
export function sceneToSvg(scene: CanvasScene, nodeIds: readonly string[], opts: RenderOpts = {}): Svg {
  const maxDim = opts.maxDim ?? 1600;
  const nodes = subtree(scene, nodeIds).slice(0, opts.maxNodes ?? 2000);
  let x0 = Infinity,
    y0 = Infinity,
    x1 = -Infinity,
    y1 = -Infinity;
  for (const n of nodes) {
    const x = num(n.x, 0),
      y = num(n.y, 0);
    x0 = Math.min(x0, x);
    y0 = Math.min(y0, y);
    x1 = Math.max(x1, x + Math.max(0, num(n.w, 0)));
    y1 = Math.max(y1, y + Math.max(0, num(n.h, 0)));
  }
  if (!nodes.length || !Number.isFinite(x0)) [x0, y0, x1, y1] = [0, 0, 100, 100];
  const bw = Math.max(1, x1 - x0),
    bh = Math.max(1, y1 - y0);
  const scale = Math.min(1, maxDim / Math.max(bw, bh));
  const width = Math.max(1, Math.round(bw * scale)),
    height = Math.max(1, Math.round(bh * scale));

  let imageBudget = opts.maxImageBytes ?? 12 * 1024 * 1024;
  const out: string[] = [];
  for (const n of nodes) {
    const p = n.props ?? {};
    const x = r2(num(n.x, 0) - x0),
      y = r2(num(n.y, 0) - y0),
      w = r2(Math.max(0, num(n.w, 0))),
      h = r2(Math.max(0, num(n.h, 0)));
    const op = num(p.opacity, 1, 0, 1);
    const g = op < 1 ? ` opacity="${r2(op)}"` : '';
    const fill = color(p.fill, 'none');
    const stroke = color(p.stroke, 'none');
    const sw = r2(num(p.strokeWidth, stroke === 'none' ? 0 : 1, 0, 1000));
    const paint = `fill="${fill}" stroke="${stroke}" stroke-width="${sw}"${g}`;
    switch (n.type) {
      case 'FRAME':
      case 'RECT': {
        const rx = r2(num(p.cornerRadius ?? p.radius, 0, 0, 1e5));
        const dflt = n.type === 'FRAME' && p.fill === undefined ? 'fill="#ffffff" stroke="#d0d0d0" stroke-width="1"' + g : paint;
        out.push(`<rect x="${x}" y="${y}" width="${w}" height="${h}" rx="${rx}" ${dflt}/>`);
        break;
      }
      case 'TEXT': {
        const size = r2(num(p.fontSize, 14, 1, 1000));
        const text = typeof p.text === 'string' ? p.text : n.name;
        const anchor = p.align === 'center' ? 'middle' : p.align === 'right' ? 'end' : 'start';
        const ax = anchor === 'middle' ? x + w / 2 : anchor === 'end' ? x + w : x;
        const weight = num(p.fontWeight, 400, 100, 900);
        const lines = text.slice(0, 5000).split(/\r?\n/).slice(0, 60);
        const tspans = lines.map((l, i) => `<tspan x="${r2(ax)}" dy="${i ? r2(size * 1.25) : 0}">${esc(l)}</tspan>`).join('');
        out.push(`<text x="${r2(ax)}" y="${r2(y + size)}" font-size="${size}" font-weight="${weight}" font-family="sans-serif" text-anchor="${anchor}" fill="${color(p.fill, '#000000')}"${g}>${tspans}</text>`);
        break;
      }
      case 'IMAGE': {
        const hash = typeof p.assetHash === 'string' ? p.assetHash : '';
        const img = hash ? opts.asset?.(hash) : null;
        if (img && img.bytes.length <= imageBudget) {
          imageBudget -= img.bytes.length;
          const mime = MIME[img.ext] ?? 'image/png';
          out.push(`<image x="${x}" y="${y}" width="${w}" height="${h}" preserveAspectRatio="none"${g} href="data:${mime};base64,${img.bytes.toString('base64')}"/>`);
        } else out.push(`<rect x="${x}" y="${y}" width="${w}" height="${h}" fill="#e8e8e8" stroke="#999999" stroke-dasharray="4 3"${g}/>`);
        break;
      }
      case 'VECTOR': {
        const d = typeof p.d === 'string' && p.d.length <= 20_000 && PATH_D.test(p.d) ? p.d : null;
        if (d) out.push(`<path transform="translate(${x} ${y})" d="${d}" ${paint}/>`);
        else out.push(`<rect x="${x}" y="${y}" width="${w}" height="${h}" fill="none" stroke="#999999" stroke-dasharray="4 3"${g}/>`);
        break;
      }
      default:
        break; // GROUP draws nothing itself
    }
  }
  const body = out.join('');
  const svg = `<svg xmlns="http://www.w3.org/2000/svg" width="${width}" height="${height}" viewBox="0 0 ${r2(bw)} ${r2(bh)}"><rect width="100%" height="100%" fill="#f5f5f5"/>${body}</svg>`;
  return { svg, width, height };
}

// ---- resvg in a worker --------------------------------------------------------------------------

interface Job {
  svg: string;
  width: number;
}

/** Rasterize on the calling thread. Only the worker (and tests of it) call this. */
export function rasterize(job: Job): Buffer {
  const r = new Resvg(job.svg, { fitTo: { mode: 'width', value: job.width }, font: { loadSystemFonts: true, defaultFontFamily: 'sans-serif' } });
  return Buffer.from(r.render().asPng());
}

if (!isMainThread && (workerData as { shephrdResvg?: Job } | null)?.shephrdResvg) {
  try {
    const png = rasterize((workerData as { shephrdResvg: Job }).shephrdResvg);
    parentPort!.postMessage({ png });
  } catch (err) {
    parentPort!.postMessage({ error: (err as Error).message });
  }
}

export async function renderPngResvg(scene: CanvasScene, nodeIds: readonly string[], opts: RenderOpts = {}): Promise<PngResult> {
  const { svg, width, height } = sceneToSvg(scene, nodeIds, opts);
  const timeoutMs = opts.timeoutMs ?? 10_000;
  const png = await new Promise<Buffer>((resolve, reject) => {
    const w = new Worker(new URL(import.meta.url), { workerData: { shephrdResvg: { svg, width } }, execArgv: [], resourceLimits: { maxOldGenerationSizeMb: 512 } });
    const timer = setTimeout(() => {
      void w.terminate();
      reject(new Error(`rendering took more than ${timeoutMs} ms`));
    }, timeoutMs);
    timer.unref();
    w.once('message', (m: { png?: Uint8Array; error?: string }) => {
      clearTimeout(timer);
      void w.terminate();
      if (m.png) resolve(Buffer.from(m.png));
      else reject(new Error(m.error ?? 'render failed'));
    });
    w.once('error', (e) => {
      clearTimeout(timer);
      reject(e);
    });
  });
  return { png, width, height, svg };
}
