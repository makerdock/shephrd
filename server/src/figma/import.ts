import { createHash } from 'node:crypto';
import { CANVAS_FIGMA_LIMITS, type CanvasNode, type CanvasSource, type FigmaComponentRef, type FigmaFile, type FigmaPageRef, type ImportFigmaPageResult } from '@shephrd/shared';
import { CanvasError, createCanvas, findFigmaCanvas, getCanvas, putAsset, saveImportedCanvas, sniffImage } from '../canvases/store.ts';
import { FigmaError, type FigmaClient } from './client.ts';
import { mapPage } from './map.ts';
import { getFigmaFile, putFigmaFile } from './store.ts';

/**
 * Link a Figma file and import its pages as canvases (docs/plans/figma-integration F2). Calls Figma through the client only.
 *
 * - `linkFile`: file meta + the page list (`depth=1`): two calls, no page content. Re-linking refreshes the cached facts and
 *   keeps what was imported.
 * - `importPage`: one `nodes` call for the page (with path geometry), one `images` call for image fills, the downloads of the
 *   fills the page uses, and one batched render call for the leaves the mapper can't draw. Then the canvas is created, or saved
 *   as a new version when the page was imported before (Figma nodes are replaced; nodes the user added, `props.local`, stay).
 * - Budgets: at most `MAX_IMAGES` fills and `MAX_RENDERS` renders per page, `IMAGE_TOTAL` bytes of images. Past a budget the
 *   node keeps a placeholder and the result says so.
 */

export const MAX_IMAGES = 150;
export const MAX_RENDERS = 60;
export const IMAGE_TOTAL = 80 * 1024 * 1024;
const RENDER_BATCH = 30;
const COMPONENTS_MAX = 500;

type Json = Record<string, unknown>;
const obj = (v: unknown): Json | null => (v && typeof v === 'object' && !Array.isArray(v) ? (v as Json) : null);
const str = (v: unknown, n = 200): string | null => (typeof v === 'string' ? v.replace(/[\u0000-\u001f\u007f]/g, ' ').slice(0, n) : null);

export interface ImportDeps {
  client: FigmaClient;
  now?: () => number;
}

const bad = (what: string): never => {
  throw new FigmaError('bad-response', `Figma's ${what} did not look as expected`);
};

export async function linkFile(deps: ImportDeps, workspaceId: string, key: string): Promise<FigmaFile> {
  const [metaRaw, fileRaw] = await Promise.all([deps.client.fileMeta(key), deps.client.file(key, { depth: 1 })]);
  const f = buildFile(deps, workspaceId, key, metaRaw, fileRaw);
  return putFigmaFile({ ...f, lastOpenedAt: (deps.now ?? Date.now)() }); // linking opens it
}

/** Refresh a linked file's cached facts and page list (one `depth=1` call; the meta was already fetched by the caller). */
export async function refreshFile(deps: ImportDeps, workspaceId: string, key: string, metaRaw: unknown): Promise<FigmaFile> {
  return buildFile(deps, workspaceId, key, metaRaw, await deps.client.file(key, { depth: 1 }));
}

function buildFile(deps: ImportDeps, workspaceId: string, key: string, metaRaw: unknown, fileRaw: unknown): FigmaFile {
  const now = (deps.now ?? Date.now)();
  const meta = obj(obj(metaRaw)?.file) ?? obj(metaRaw) ?? {};
  const file = obj(fileRaw) ?? bad('file');
  const doc = obj(file.document) ?? bad('file document');
  const pagesRaw = Array.isArray(doc.children) ? (doc.children as unknown[]) : [];
  const prev = getFigmaFile(workspaceId, key);
  const prevPages = new Map(prev?.pages.map((p) => [p.id, p]));
  const pages: FigmaPageRef[] = [];
  for (const raw of pagesRaw) {
    const p = obj(raw);
    const id = str(p?.id, 40);
    if (!id || p?.type !== 'CANVAS') continue;
    const before = prevPages.get(id);
    pages.push({ id, name: str(p?.name, 140) ?? 'Page', canvasId: before?.canvasId ?? findFigmaCanvas(workspaceId, key, id)?.id ?? null, nodeCount: before?.nodeCount ?? null, truncated: before?.truncated ?? false, importedVersion: before?.importedVersion ?? null, contentHash: before?.contentHash ?? null });
  }
  // A page Figma no longer lists keeps its canvas; it stays in the list, marked removed.
  const seen = new Set(pages.map((p) => p.id));
  for (const before of prev?.pages ?? []) if (!seen.has(before.id) && before.canvasId) pages.push({ ...before, removed: true });
  const components: FigmaComponentRef[] = [];
  for (const [id, c] of Object.entries(obj(file.components) ?? {})) {
    const o = obj(c);
    if (components.length >= COMPONENTS_MAX) break;
    components.push({ id: str(id, 64) ?? '', name: str(o?.name, 140) ?? 'Component', description: str(o?.description, 300) || null });
  }
  const lastTouched = typeof meta.last_touched_at === 'string' ? Date.parse(meta.last_touched_at) : typeof file.lastModified === 'string' ? Date.parse(file.lastModified) : NaN;
  return putFigmaFile({
    key,
    workspaceId,
    name: str(file.name, 140) ?? str(meta.name, 140) ?? 'Untitled',
    owner: str(obj(meta.creator)?.handle, 100) ?? prev?.owner ?? null,
    editorType: str(file.editorType, 20) ?? str(meta.editor_type, 20),
    version: str(file.version, 64) ?? str(meta.version, 64) ?? '',
    lastModified: Number.isFinite(lastTouched) ? lastTouched : null,
    pages,
    components,
    linkedAt: prev?.linkedAt ?? now,
    fetchedAt: now,
    lastOpenedAt: prev ? prev.lastOpenedAt : now,
  });
}

/**
 * The re-import's scene: Figma's nodes, then the user's own (`props.local`), which draw above them. Room for the user's nodes
 * is reserved: if both don't fit in `cap`, the last Figma nodes are dropped (never the user's). A local node whose id equals a
 * Figma node's is renamed (`<id>-local`), and so are the `parentId`s that pointed at it, so both are kept; a local node whose
 * parent is gone moves to the top level.
 */
export function mergeLocalNodes(figma: CanvasNode[], existing: CanvasNode[], cap: number): { nodes: CanvasNode[]; truncated: boolean } {
  const local = existing.filter((n) => n.props.local === true);
  const kept = figma.slice(0, Math.max(0, cap - local.length));
  const taken = new Set(kept.map((n) => n.id));
  const localIds = new Set(local.map((n) => n.id));
  const rename = new Map<string, string>();
  for (const n of local) {
    let id = n.id;
    if (taken.has(id)) {
      const base = `${n.id}-local`.slice(0, 58);
      id = base;
      for (let i = 2; taken.has(id) || (localIds.has(id) && id !== n.id); i++) id = `${base}-${i}`;
      rename.set(n.id, id);
    }
    taken.add(id);
  }
  const out = local.map((n) => {
    const parent = n.parentId !== null && localIds.has(n.parentId) ? (rename.get(n.parentId) ?? n.parentId) : n.parentId;
    return { ...n, id: rename.get(n.id) ?? n.id, parentId: parent !== null && !taken.has(parent) ? null : parent };
  });
  return { nodes: [...kept, ...out], truncated: kept.length < figma.length };
}

/** Download the image fills the page uses (budgeted), keyed by `imageRef`. */
async function fetchFills(deps: ImportDeps, key: string, refs: string[], warn: (w: string) => void) {
  const got = new Map<string, { hash: string; ext: string; bytes: Buffer }>();
  if (!refs.length) return got;
  const meta = obj(obj(await deps.client.fileImages(key))?.meta);
  const urls = obj(meta?.images) ?? {};
  let total = 0;
  let n = 0;
  for (const ref of refs) {
    const url = str(urls[ref], 2048);
    if (!url) continue;
    if (n >= MAX_IMAGES) {
      warn(`more than ${MAX_IMAGES} images on the page: the rest are placeholders`);
      break;
    }
    try {
      const { bytes } = await deps.client.download(url);
      const kind = sniffImage(bytes);
      if (!kind) continue;
      if (total + bytes.length > IMAGE_TOTAL) {
        warn('image budget reached: the rest are placeholders');
        break;
      }
      total += bytes.length;
      n++;
      got.set(ref, { hash: createHash('sha256').update(bytes).digest('hex'), ext: kind.ext, bytes });
    } catch (e) {
      if (e instanceof FigmaError && (e.code === 'rate-limited' || e.code === 'invalid-token')) throw e;
      warn(`an image could not be downloaded (${e instanceof FigmaError ? e.code : 'error'})`);
    }
  }
  return got;
}

/** Render leaves with Figma: figmaId → image. */
async function fetchRenders(deps: ImportDeps, key: string, ids: string[], warn: (w: string) => void) {
  const got = new Map<string, { hash: string; ext: string; bytes: Buffer }>();
  const want = ids.slice(0, MAX_RENDERS);
  if (ids.length > want.length) warn(`${ids.length - want.length} node(s) beyond the ${MAX_RENDERS} render budget are placeholders`);
  for (let i = 0; i < want.length; i += RENDER_BATCH) {
    const batch = want.slice(i, i + RENDER_BATCH);
    const images = obj(obj(await deps.client.renderImages(key, batch, { format: 'png', scale: 2 }))?.images) ?? {};
    for (const id of batch) {
      const url = str(images[id], 2048);
      if (!url) continue;
      try {
        const { bytes } = await deps.client.download(url);
        const kind = sniffImage(bytes);
        if (kind) got.set(id, { hash: createHash('sha256').update(bytes).digest('hex'), ext: kind.ext, bytes });
      } catch (e) {
        if (e instanceof FigmaError && (e.code === 'rate-limited' || e.code === 'invalid-token')) throw e;
        warn('a node render could not be downloaded');
      }
    }
  }
  return got;
}

/**
 * Import one page. With `onlyIfChanged` (the Update path) a page whose Figma JSON hashes the same as at the last import is
 * not re-imported: nothing is downloaded or saved, the page's `importedVersion` moves to the file's version, and `null` comes back.
 */
export async function importPage(deps: ImportDeps, workspaceId: string, key: string, pageId: string, author?: string): Promise<ImportFigmaPageResult>;
export async function importPage(deps: ImportDeps, workspaceId: string, key: string, pageId: string, author: string | undefined, opts: { onlyIfChanged: true }): Promise<ImportFigmaPageResult | null>;
export async function importPage(deps: ImportDeps, workspaceId: string, key: string, pageId: string, author = 'user', opts: { onlyIfChanged?: boolean } = {}): Promise<ImportFigmaPageResult | null> {
  const now = (deps.now ?? Date.now)();
  const file = getFigmaFile(workspaceId, key);
  const pageRef = file?.pages.find((p) => p.id === pageId);
  if (!file || !pageRef) throw new CanvasError(404, 'that page is not in a linked file of this Workspace');

  const nodesRaw = obj(obj(await deps.client.fileNodes(key, [pageId], { geometry: 'paths' }))?.nodes);
  const page = obj(obj(nodesRaw?.[pageId])?.document) ?? bad('page');
  const contentHash = createHash('sha256').update(JSON.stringify(page)).digest('hex');
  if (opts.onlyIfChanged && pageRef.contentHash === contentHash && pageRef.canvasId) {
    putFigmaFile({ ...file, pages: file.pages.map((p) => (p.id === pageId ? { ...p, importedVersion: file.version } : p)) });
    return null;
  }
  const warnings: string[] = [];
  const warn = (w: string) => void (warnings.length < 50 && warnings.push(w));

  // First pass finds the image refs; fills are fetched, then the real mapping knows each asset hash.
  const probe = mapPage(page);
  const fills = await fetchFills(deps, key, probe.imageRefs, warn);
  const mapped = mapPage(page, { images: new Map([...fills].map(([ref, f]) => [ref, { hash: f.hash, ext: f.ext }])) });
  const renders = await fetchRenders(deps, key, mapped.rasterize, warn);
  const byFigma = new Map<string, CanvasNode>();
  for (const n of mapped.nodes) if (typeof n.props.figmaId === 'string') byFigma.set(n.props.figmaId, n);
  for (const [fid, r] of renders) {
    const node = byFigma.get(fid);
    if (node) Object.assign(node.props, { assetHash: r.hash, assetExt: r.ext });
  }
  const assets = new Map<string, Buffer>();
  for (const f of [...fills.values(), ...renders.values()]) assets.set(f.hash, f.bytes);

  const version = file.version;
  const source: CanvasSource = { kind: 'figma', fileKey: key, pageId, fileVersion: version };
  const name = `${file.name} - ${pageRef.name}`.slice(0, 140);
  const cid = pageRef.canvasId ?? findFigmaCanvas(workspaceId, key, pageId)?.id ?? null;
  const existing = cid ? getCanvas(workspaceId, cid) : null;

  // The read of the canvas and its save below run in one tick (the store is synchronous), so nothing in this process can
  // change the canvas in between: no retry is needed, and a stale-version 409 here would be a bug, not a race.
  const merged = mergeLocalNodes(mapped.nodes, existing?.scene.nodes ?? [], CANVAS_FIGMA_LIMITS.nodes);
  const nodes = merged.nodes;
  const truncated = mapped.truncated || merged.truncated;
  if (merged.truncated && !mapped.truncated) warnings.push(`the page plus your own nodes is over ${CANVAS_FIGMA_LIMITS.nodes}: the last Figma nodes are left out`);
  const scene = { schemaVersion: 1 as const, nodes };
  const canvas = existing ? saveImportedCanvas(workspaceId, existing.id, existing.version, scene, source, author, now) : createCanvas(workspaceId, { name, scene }, author, now, source);
  for (const [hash, bytes] of assets) putAsset(workspaceId, canvas.id, hash, bytes);

  const updated = putFigmaFile({
    ...file,
    lastOpenedAt: now,
    pages: file.pages.map((p) => (p.id === pageId ? { ...p, canvasId: canvas.id, nodeCount: nodes.length, truncated, importedVersion: version, contentHash } : p)),
  });
  const { scene: _scene, ...summary } = canvas;
  return {
    file: updated,
    canvas: summary,
    stats: { nodes: nodes.length, images: fills.size, rasterized: renders.size, unknownTypes: mapped.unknownTypes, approximated: mapped.approximated },
    warnings: [...mapped.warnings, ...warnings].slice(0, 50),
    truncated,
  };
}
