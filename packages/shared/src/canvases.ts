/**
 * Design canvases: one lightweight, versioned scene per canvas, kept per Workspace (docs/API.md "Canvases"). The server
 * stores a scene as opaque, validated JSON: node text (`name`, `props`) is untrusted data, never interpreted, because the
 * scene is later handed to agents. Code: `server/src/canvases/`. Swift mirror: `mac/…/Models/Wire.swift`.
 */

/** The only scene format the server writes. A scene with another `schemaVersion` is refused. */
export const CANVAS_SCHEMA_VERSION = 1;

export const CANVAS_NODE_TYPES = ['FRAME', 'TEXT', 'IMAGE', 'RECT', 'VECTOR', 'GROUP'] as const;
export type CanvasNodeType = (typeof CANVAS_NODE_TYPES)[number];

/** `cnv-` + 12 hex. */
export const CANVAS_ID_PATTERN = /^cnv-[0-9a-f]{12}$/;

/** Hard limits that don't depend on the environment. Scene bytes, asset bytes and node count come from `SHEPHRD_CANVAS_MAX_*`. */
export const CANVAS_LIMITS = { name: 140, nodeName: 200, nodeId: 64, versionsKept: 50, propsDepth: 8, coordinate: 1e7 } as const;

export interface CanvasNode {
  /** Unique within the scene: 1–64 of `[A-Za-z0-9_.:-]`. */
  id: string;
  type: CanvasNodeType;
  name: string;
  x: number;
  y: number;
  w: number;
  h: number;
  /** Another node of the same scene (acyclic), or null at the top level. */
  parentId: string | null;
  /** Type-specific properties (fill, text, an image's `assetHash`…). A plain JSON object; the server never reads it. */
  props: Record<string, unknown>;
}

export interface CanvasScene {
  schemaVersion: typeof CANVAS_SCHEMA_VERSION;
  nodes: CanvasNode[];
}

/**
 * Where a canvas came from, set only by the server's importers (never by a client request). A canvas with a `figma` source is one
 * page of a Figma file (docs/plans/figma-integration); it has the larger caps in `CANVAS_FIGMA_LIMITS`.
 */
export interface CanvasSource {
  kind: 'figma';
  fileKey: string;
  pageId: string;
  /** The Figma file `version` the scene was imported from. */
  fileVersion: string;
}

/** Caps for a canvas with a Figma source: real design pages are much bigger than hand-made ones (those keep `SHEPHRD_CANVAS_MAX_*`). */
export const CANVAS_FIGMA_LIMITS = { nodes: 20000, sceneBytes: 20 * 1024 * 1024 } as const;

/** A canvas without its scene (the list). */
export interface CanvasSummary {
  id: string;
  workspaceId: string;
  name: string;
  /** Starts at 1; +1 on every save or restore. */
  version: number;
  nodeCount: number;
  /** Bytes of the current scene. */
  bytes: number;
  createdAt: number;
  updatedAt: number;
  /** Set on a canvas the server imported (a Figma page); absent on a hand-made one. */
  source?: CanvasSource;
}

export interface Canvas extends CanvasSummary {
  scene: CanvasScene;
}

/** `POST /workspaces/:id/canvases`. */
export interface CreateCanvasRequest {
  name: string;
  /** Defaults to an empty scene. */
  scene?: CanvasScene;
}

/** `PUT /workspaces/:id/canvases/:cid`: a compare-and-swap on `baseVersion` (409 with `currentVersion` when it is stale). */
export interface SaveCanvasRequest {
  baseVersion: number;
  scene: CanvasScene;
  /** Renames the canvas when given. */
  name?: string;
}

/** `POST …/:cid/restore`: save version `version`'s scene as a new version (409 like a save). */
export interface RestoreCanvasRequest {
  version: number;
  baseVersion: number;
}

/** The 409 body of a save or restore. */
export interface CanvasConflict {
  error: string;
  currentVersion: number;
}

/** One kept version of a canvas (the last 50). */
export interface CanvasVersion {
  canvasId: string;
  version: number;
  createdAt: number;
  /** Who saved it: `user`, `Workspace agent` or a Project's name. */
  author: string;
  bytes: number;
}

/** `PUT …/:cid/assets/:hash`: the hash is the sha256 (hex) of the image bytes. */
export interface CanvasAsset {
  hash: string;
  /** `png`, `jpg`, `gif` or `webp`. */
  ext: string;
  bytes: number;
}

/**
 * A reference to part of a canvas that rides on a message (`canvasChips` on a send request; docs/API.md "Canvas chips"):
 * the server resolves it to a capped, fenced JSON subtree plus a PNG and appends both to what the agent receives. Only
 * canvases of the sender's own Workspace resolve. Swift mirror: `CanvasChips.swift`.
 */
export interface CanvasChip {
  canvasId: string;
  /** The saved version the chip was made from; it resolves against exactly that one, never "latest". */
  version: number;
  /** The chip's nodes (their descendants come with them). Empty = the whole canvas. */
  nodeIds: string[];
}

/**
 * `GET /workspaces/:id/canvases/:cid/export?format=html[&version=N]`: the canvas as one HTML file Sheet imports
 * (File → Import HTML…, or pasted on its canvas). One-way and lossy: see docs/API.md "Export for Sheet". Swift mirror: `SheetExport` in `Wire.swift`.
 */
export interface SheetExportStats {
  frames: number;
  groups: number;
  rects: number;
  text: number;
  images: number;
  vectors: number;
  /** Nodes imported from Figma (`props.figma`): marked `data-shephrd-readonly` in the file. */
  readOnly: number;
  /** The user's own notes over Figma nodes (`props.local`): kept as marked layers, not dropped. */
  annotations: number;
  /** Image nodes whose picture is not in the asset store (or too big): exported as a placeholder box. */
  missingImages: number;
}

export interface SheetExport {
  canvasId: string;
  /** The saved version exported. */
  version: number;
  format: 'html';
  /** A safe file name, `<canvas name>.html`. */
  fileName: string;
  bytes: number;
  stats: SheetExportStats;
  /** What was approximated or left out (gradients, auto-layout, a capped node count…). */
  warnings: string[];
  html: string;
}

/** Sheet's import takes at most this many nodes per call (`MAX_IMPORT_NODES` in its `sheet-model/src/html.rs`); the export stops there. */
export const SHEET_IMPORT_MAX_NODES = 5000;
