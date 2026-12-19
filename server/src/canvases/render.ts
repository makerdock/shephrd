import type { CanvasScene } from '@shephrd/shared';
import { renderPngResvg } from './render-resvg.ts';

/**
 * Headless rendering of a canvas (part) to a PNG, on the server. This file is the seam: `renderPng` is what every caller
 * uses, and the engine behind it is the single line at the bottom. The interim engine is scene → SVG → PNG with resvg
 * (`render-resvg.ts`, which says how faithful it is); the OpenPencil WASM engine replaces it by changing that line.
 */

export interface RenderOpts {
  /** Long side of the output in pixels; default 1600. */
  maxDim?: number;
  /** Nodes drawn at most; default 2000. */
  maxNodes?: number;
  /** Wall-clock cap in ms; default 10 000. */
  timeoutMs?: number;
  /** Total image bytes embedded; default 12 MB. */
  maxImageBytes?: number;
  /** The stored image for an asset hash, or null. */
  asset?: (hash: string) => { bytes: Buffer; ext: string } | null;
}

export interface PngResult {
  png: Buffer;
  width: number;
  height: number;
  /** The SVG the PNG was made from, when the engine goes through one (`canvas_export` svg). */
  svg?: string;
  /** Who drew it: `figma` (Figma's own render of the node) or `approximate` (our resvg drawing). */
  renderer?: 'figma' | 'approximate';
}

/** `nodeIds` empty = the whole scene; otherwise those nodes and their descendants. */
export type RenderPng = (scene: CanvasScene, nodeIds: readonly string[], opts?: RenderOpts) => Promise<PngResult>;

export const renderPng: RenderPng = renderPngResvg;
export { sceneToSvg, subtree } from './render-resvg.ts';
