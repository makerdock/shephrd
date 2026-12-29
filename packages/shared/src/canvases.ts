/**
 * Design canvases: one lightweight, versioned scene per canvas, kept per Workspace (docs/API.md "Canvases"). The server
 * stores a scene as opaque, validated JSON: node text (`name`, `props`) is untrusted data, never interpreted, because the
 * scene is later handed to agents. Code: `server/src/canvases/`. Swift mirror: `mac/…/Models/Wire.swift`.
 */

/** The current scene format (v2). Every v2 addition is optional, so a v1 scene is also a valid v2 scene once its version is bumped. */
export const CANVAS_SCHEMA_VERSION = 2;
/** What the server accepts on write and on read; any other `schemaVersion` is refused. */
export const CANVAS_SCHEMA_VERSIONS = [1, 2] as const;
export type CanvasSchemaVersion = (typeof CANVAS_SCHEMA_VERSIONS)[number];

/** The v1 types, then (v2) the shapes OpenPencil draws natively. */
export const CANVAS_NODE_TYPES = ['FRAME', 'TEXT', 'IMAGE', 'RECT', 'VECTOR', 'GROUP', 'BOOLEAN', 'ELLIPSE', 'STAR', 'POLYGON', 'LINE'] as const;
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
  schemaVersion: CanvasSchemaVersion;
  nodes: CanvasNode[];
  /** v2, optional: pages, shared styles and variables sit beside the nodes. Plain JSON the server validates for shape and size only. */
  pages?: CanvasPage[];
  styles?: CanvasStyle[];
  variables?: CanvasVariable[];
}

/** A page of the scene; a node belongs to one by `props.pageId` (absent = the first page). */
export interface CanvasPage {
  id: string;
  name: string;
}
/** A shared style a node points at with `props.styleRefs`. `value` is a paint, text or effect list (same shapes as the node props). */
export interface CanvasStyle {
  id: string;
  kind: 'FILL' | 'STROKE' | 'TEXT' | 'EFFECT';
  name: string;
  value: unknown;
}
export interface CanvasVariable {
  id: string;
  collection: string;
  name: string;
  /** Value per mode name. */
  modes: Record<string, unknown>;
}

/**
 * The v2 node `props` vocabulary. It lives in `props` (the server never reads it) and maps one to one onto OpenPencil's native node
 * fields (mac/web/canvas/src/adapter.js). All optional; v1 props (fill, stroke, radius, layout…) keep their meaning.
 */
export interface CanvasNodePropsV2 {
  /** Degrees, clockwise, about the node's centre. */
  rotation?: number;
  /** Per-corner radii [topLeft, topRight, bottomRight, bottomLeft]; wins over `radius`. */
  radii?: [number, number, number, number];
  strokeAlign?: 'inside' | 'center' | 'outside';
  /** Dash lengths, alternating dash and gap. */
  dash?: number[];
  /** Replaces `fill` when present; first paint is the bottom one. */
  fills?: CanvasPaint[];
  effects?: CanvasEffect[];
  /** Resize behaviour against the parent frame. */
  constraints?: { h: 'MIN' | 'MAX' | 'CENTER' | 'STRETCH' | 'SCALE'; v: 'MIN' | 'MAX' | 'CENTER' | 'STRETCH' | 'SCALE' };
  /** Auto-layout additions beside v1 `layout`: wrapping and per-axis sizing. */
  layoutWrap?: boolean;
  layoutSizing?: { w?: 'FIXED' | 'HUG' | 'FILL'; h?: 'FIXED' | 'HUG' | 'FILL' };
  /** A node that is an instance of another node (a component) of the same scene. */
  componentId?: string;
  isComponent?: boolean;
  /** Per-node-id property overrides of an instance. */
  overrides?: Record<string, Record<string, unknown>>;
  /** Style ids by slot, e.g. `{ fill: 'sty-1' }`. */
  styleRefs?: Record<string, string>;
  /** STAR / POLYGON: number of points or sides. */
  pointCount?: number;
  /** BOOLEAN: how the children combine. */
  booleanOp?: 'UNION' | 'SUBTRACT' | 'INTERSECT' | 'EXCLUDE';
  pageId?: string;
}
/** `color` is `#RRGGBB[AA]`. Gradient stops run 0..1. */
export type CanvasPaint =
  | { type: 'SOLID'; color: string; opacity?: number; visible?: boolean }
  | { type: 'LINEAR' | 'RADIAL'; stops: { pos: number; color: string }[]; opacity?: number; visible?: boolean };
export interface CanvasEffect {
  type: 'DROP_SHADOW' | 'INNER_SHADOW' | 'LAYER_BLUR' | 'BACKGROUND_BLUR';
  color?: string;
  x?: number;
  y?: number;
  blur?: number;
  spread?: number;
  visible?: boolean;
}

/**
 * Upgrade a v1 scene to v2 in memory. Lossless and idempotent: nodes (including Figma-imported read-only ones and any unknown
 * props) are carried over as the same objects, only `schemaVersion` changes; a v2 scene comes back as is. Does not validate.
 */
export function migrateScene(scene: CanvasScene): CanvasScene {
  return scene.schemaVersion === CANVAS_SCHEMA_VERSION ? scene : { ...scene, schemaVersion: CANVAS_SCHEMA_VERSION };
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
