import { createHash, randomBytes } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import type { Canvas } from '@shephrd/shared';
import { canvasDir } from '../canvases/store.ts';
import { FigmaError, createFigmaClient, type FigmaClient } from './client.ts';

/**
 * Figma's own picture of a selection (F4), for chips and `canvas_export`. When a chip names exactly one Figma node of a
 * Figma canvas (descendants of a chosen node don't count as extra), the server asks Figma to render that node **at the file
 * version the canvas was imported at** (so the picture matches the JSON subtree sent with it), downloads it, and keeps it under
 * `<canvas>/renders/` keyed by version + node: a second chip on the same node makes no Figma call. Anything else (no node = the
 * whole page, several roots, a node the user drew, a rate limit, no token) returns a reason and the caller falls back to our
 * approximate drawing and says so.
 */

const MAX_PNG = 3 * 1024 * 1024;
const REASONS: Record<string, string> = {
  'rate-limited': 'Figma is rate limiting the token',
  'no-token': 'no Figma token is set',
  'invalid-token': 'the Figma token was refused',
  'not-found': 'Figma no longer has that node',
};

export type FigmaRender = { ok: true; result: { png: Buffer; width: number; height: number } } | { ok: false; reason: string | null };

const cachePath = (canvas: Canvas, figmaId: string, version: string) => path.join(canvasDir(canvas), 'renders', `${createHash('sha1').update(`${version}|${figmaId}`).digest('hex')}.png`);

const dims = (png: Buffer) => (png.length >= 24 ? { width: png.readUInt32BE(16), height: png.readUInt32BE(20) } : { width: 0, height: 0 });

/** A test seam: the client chips and `canvas_export` use for Figma renders (null = the real one, built from FIGMA_TOKEN). */
let shared: FigmaClient | null = null;
export const setFigmaRenderClient = (c: FigmaClient | null) => void (shared = c);

export async function figmaRenderPng(canvas: Canvas, nodeIds: readonly string[], client: FigmaClient = shared ?? createFigmaClient()): Promise<FigmaRender> {
  const src = canvas.source;
  if (src?.kind !== 'figma') return { ok: false, reason: null };
  if (!nodeIds.length) return { ok: false, reason: 'the whole page is drawn approximately; pick a frame for Figma\'s render' };
  const chosen = new Set(nodeIds);
  const byId = new Map(canvas.scene.nodes.map((n) => [n.id, n]));
  // Roots of the selection: chosen nodes with no chosen ancestor.
  const roots = nodeIds.filter((id) => {
    for (let p = byId.get(id)?.parentId; p; p = byId.get(p)?.parentId) if (chosen.has(p)) return false;
    return true;
  });
  const node = roots.length === 1 ? byId.get(roots[0]!) : undefined;
  const figmaId = node && node.props.figma === true && typeof node.props.figmaId === 'string' ? node.props.figmaId : null;
  if (!figmaId || node?.props.local === true) return { ok: false, reason: roots.length > 1 ? 'several nodes are selected; pick one for Figma\'s render' : 'that node was drawn here, not in Figma' };

  const file = cachePath(canvas, figmaId, src.fileVersion);
  try {
    const hit = fs.readFileSync(file);
    return { ok: true, result: { png: hit, ...dims(hit) } };
  } catch {
    /* not cached */
  }
  try {
    for (const scale of [2, 1]) {
      const out = (await client.renderImages(src.fileKey, [figmaId], { format: 'png', scale, version: src.fileVersion || undefined })) as { images?: Record<string, unknown> } | null;
      const url = out?.images?.[figmaId];
      if (typeof url !== 'string') return { ok: false, reason: 'Figma returned no picture for that node' };
      const { bytes } = await client.download(url);
      if (bytes.length > MAX_PNG && scale === 2) continue;
      if (bytes.length > MAX_PNG) return { ok: false, reason: 'the Figma picture is over 3 MB' };
      fs.mkdirSync(path.dirname(file), { recursive: true });
      const tmp = `${file}.${randomBytes(4).toString('hex')}.tmp`;
      fs.writeFileSync(tmp, bytes);
      fs.renameSync(tmp, file);
      return { ok: true, result: { png: bytes, ...dims(bytes) } };
    }
    return { ok: false, reason: 'the Figma picture is over 3 MB' };
  } catch (e) {
    return { ok: false, reason: e instanceof FigmaError ? (REASONS[e.code] ?? 'Figma could not render it') : 'Figma could not render it' };
  }
}
