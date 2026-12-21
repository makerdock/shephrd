import express, { type Request, type Response } from 'express';
import type { Fleet } from '../fleet.ts';
import { ScopeError, resolveCaller } from '../hierarchy/scope.ts';
import { fenceData } from '../prodwatch/research-brief.ts';
import { DATA_NOTE, ChipError, exportSvg, loadCanvas, renderCanvasWithNote, subtreeText } from './resolve.ts';

/**
 * `canvas_read` and `canvas_export` for agents (docs/API.md "Canvas tools"): read-only, and only canvases of the caller's
 * own Workspace (another Workspace's id is a 404, like a missing one). The text is the same capped, fenced, untrusted-data
 * block a canvas chip becomes.
 */

export const EXPORT_LIMITS = { svgBytes: 256 * 1024, pngBytes: 3 * 1024 * 1024 } as const;

export interface CanvasToolArgs {
  canvasId?: unknown;
  nodeIds?: unknown;
  format?: unknown;
}

const ids = (v: unknown): string[] => {
  if (v == null) return [];
  if (!Array.isArray(v) || v.length > 100 || v.some((x) => typeof x !== 'string' || x.length > 64)) throw new ChipError(400, 'nodeIds must be a list of at most 100 node ids');
  return v as string[];
};

/** `canvas_read`: `{canvasId, version, name, nodes, truncated, text}`. */
export function canvasRead(workspaceId: string, a: CanvasToolArgs) {
  const canvas = loadCanvas(workspaceId, a.canvasId);
  const sub = subtreeText(canvas, ids(a.nodeIds));
  return { canvasId: canvas.id, version: canvas.version, nodes: sub.nodes, truncated: sub.truncated, text: sub.text };
}

export type CanvasExport =
  | { canvasId: string; version: number; format: 'svg'; width: number; height: number; text: string }
  | { canvasId: string; version: number; format: 'png'; width: number; height: number; bytes: number; renderer: 'figma' | 'approximate'; note?: string; base64: string };

/** `canvas_export`: an SVG (fenced text) or a PNG (base64; the caller writes it to a file). */
export async function canvasExport(workspaceId: string, a: CanvasToolArgs): Promise<CanvasExport> {
  const canvas = loadCanvas(workspaceId, a.canvasId);
  const nodeIds = ids(a.nodeIds);
  const format = a.format ?? 'png';
  if (format === 'svg') {
    const s = exportSvg(workspaceId, canvas, nodeIds);
    if (s.svg.length > EXPORT_LIMITS.svgBytes) throw new ChipError(413, 'that selection is too large as SVG: export fewer nodes');
    return { canvasId: canvas.id, version: canvas.version, format: 'svg', width: s.width, height: s.height, text: [DATA_NOTE, fenceData(s.svg, 'svg')].join('\n') };
  }
  if (format !== 'png') throw new ChipError(400, 'format must be png or svg');
  subtreeText(canvas, nodeIds); // the node ids must exist
  const { result: out, note } = await renderCanvasWithNote(workspaceId, canvas, nodeIds);
  if (out.png.length > EXPORT_LIMITS.pngBytes) throw new ChipError(413, 'that selection is too large as PNG: export fewer nodes');
  return { canvasId: canvas.id, version: canvas.version, format: 'png', width: out.width, height: out.height, bytes: out.png.length, renderer: out.renderer ?? 'approximate', ...(note ? { note } : {}), base64: out.png.toString('base64') };
}

export function canvasMcpRouter(fleet: Fleet) {
  const r = express.Router();
  const fail = (res: Response, err: unknown) => {
    const status = err instanceof ChipError || err instanceof ScopeError ? err.status : 500;
    res.status(status).json({ error: (err as Error).message });
  };
  const workspaceOf = (req: Request) => {
    const pane = req.headers['x-shephrd-pane'];
    return resolveCaller(fleet, typeof pane === 'string' ? pane : undefined).workspace.id;
  };
  const args = (req: Request): CanvasToolArgs => {
    const q = req.query.nodeIds;
    const nodeIds = typeof q === 'string' ? q.split(',').filter(Boolean) : undefined;
    return { canvasId: req.params.cid, nodeIds, format: req.query.format };
  };

  r.get('/mcp/canvases/:cid', (req, res) => {
    try {
      res.json(canvasRead(workspaceOf(req), args(req)));
    } catch (err) {
      fail(res, err);
    }
  });
  r.get('/mcp/canvases/:cid/export', async (req, res) => {
    try {
      res.json(await canvasExport(workspaceOf(req), args(req)));
    } catch (err) {
      fail(res, err);
    }
  });
  return r;
}
