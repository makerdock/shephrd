import express, { type Request, type Response } from 'express';
import type { CanvasNode, FigmaFile } from '@shephrd/shared';
import { getCanvas } from '../canvases/store.ts';
import { DATA_NOTE, cleanText } from '../canvases/resolve.ts';
import type { Fleet } from '../fleet.ts';
import { ScopeError, resolveCaller } from '../hierarchy/scope.ts';
import { fenceData } from '../prodwatch/research-brief.ts';
import { getFigmaFile, listFigmaFiles } from './store.ts';

/**
 * `figma_files` for agents (docs/API.md "Figma tools"): the Figma files linked to the caller's own Workspace, or one file's
 * outline. Read-only and cache-only: it never calls Figma and never sees the token. Names are untrusted, so the readable
 * `text` is capped and fenced like `canvas_read`.
 */

const TOP_FRAMES = 40;
const COMPONENTS = 100;

export class FigmaToolError extends Error {
  status: number;
  constructor(status: number, message: string) {
    super(message);
    this.status = status;
  }
}

const KEY = /^[A-Za-z0-9]{10,64}$/;

function brief(f: FigmaFile) {
  return {
    key: f.key,
    name: cleanText(f.name, 140),
    owner: f.owner ? cleanText(f.owner, 100) : null,
    version: cleanText(f.version, 64),
    lastModified: f.lastModified,
    pages: f.pages.map((p) => ({ id: cleanText(p.id, 40), name: cleanText(p.name, 140), canvasId: p.canvasId, imported: !!p.canvasId, nodeCount: p.nodeCount, truncated: p.truncated, ...(p.removed ? { removed: true } : {}) })),
    components: f.components.length,
  };
}

/** Top-level frames of a page: the root nodes, and the frames inside a root SECTION. */
function topFrames(nodes: CanvasNode[]) {
  const roots = nodes.filter((n) => n.parentId === null && n.props.local !== true);
  const out: CanvasNode[] = [];
  for (const r of roots) {
    if (r.props.figmaType === 'SECTION') out.push(r, ...nodes.filter((n) => n.parentId === r.id && n.type === 'FRAME'));
    else out.push(r);
  }
  return out.slice(0, TOP_FRAMES).map((n) => ({ nodeId: n.id, name: cleanText(n.name, 140), type: cleanText(n.props.figmaType ?? n.type, 40), w: n.w, h: n.h, ...(n.parentId ? { parentId: n.parentId } : {}) }));
}

export function figmaFiles(workspaceId: string, key?: unknown) {
  if (key === undefined || key === null || key === '') {
    const files = listFigmaFiles(workspaceId).map(brief);
    return { files, text: [DATA_NOTE, fenceData(files.map((f) => JSON.stringify(f)).join('\n') || '(no Figma files are linked to this Workspace)', 'json')].join('\n') };
  }
  if (typeof key !== 'string' || !KEY.test(key)) throw new FigmaToolError(400, 'key is a Figma file key');
  const f = getFigmaFile(workspaceId, key);
  if (!f) throw new FigmaToolError(404, 'no such Figma file in this Workspace');
  const pages = f.pages.map((p) => {
    const c = p.canvasId && !p.removed ? getCanvas(workspaceId, p.canvasId) : null;
    return { ...brief(f).pages.find((x) => x.id === cleanText(p.id, 40))!, canvasVersion: c?.version ?? null, topFrames: c ? topFrames(c.scene.nodes) : [] };
  });
  const components = f.components.slice(0, COMPONENTS).map((c) => ({ id: cleanText(c.id, 64), name: cleanText(c.name, 140), description: c.description ? cleanText(c.description, 300) : null }));
  const file = { ...brief(f), pages, components: components, componentCount: f.components.length };
  const lines = [`figma file ${f.key} "${cleanText(f.name, 140)}" version ${cleanText(f.version, 64)}: ${pages.length} page(s), ${f.components.length} component(s). Read a page with canvas_read(canvasId); pick nodes by nodeId.`, JSON.stringify(file)];
  return { file, text: [DATA_NOTE, fenceData(lines.join('\n'), 'json')].join('\n') };
}

export function figmaMcpRouter(fleet: Fleet) {
  const r = express.Router();
  const fail = (res: Response, err: unknown) => res.status(err instanceof FigmaToolError || err instanceof ScopeError ? err.status : 500).json({ error: (err as Error).message });
  const workspaceOf = (req: Request) => {
    const pane = req.headers['x-shephrd-pane'];
    return resolveCaller(fleet, typeof pane === 'string' ? pane : undefined).workspace.id;
  };
  r.get('/mcp/figma/files', (req, res) => {
    try {
      res.json(figmaFiles(workspaceOf(req)));
    } catch (e) {
      fail(res, e);
    }
  });
  r.get('/mcp/figma/files/:key', (req, res) => {
    try {
      res.json(figmaFiles(workspaceOf(req), req.params.key));
    } catch (e) {
      fail(res, e);
    }
  });
  return r;
}
