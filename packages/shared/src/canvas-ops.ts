/**
 * Canvas edit operations (Figma-like D2): one op list that the page's gestures, undo/redo and the server all speak, and a pure,
 * headless `applyCanvasOps` that runs it on a `CanvasScene` (no DOM, no store). `applyCanvasOps` returns the new scene and the
 * inverse ops, so undo is "apply the inverse"; a batch is atomic (any bad op rejects the whole batch). Server entry point (behind
 * `SHEPHRD_CANVAS_SCHEMA_V2`): `POST /workspaces/:id/canvases/:cid/ops` (docs/API.md). Swift mirror: `mac/…/Models/Wire.swift`
 * (`CanvasOp`, `CanvasNodePatch`, `ApplyCanvasOpsRequest`, `ApplyCanvasOpsResponse`).
 *
 * `index` is a position in `scene.nodes` (the paint order, first = bottom) as it is AFTER the op, so an op and its inverse
 * restore the same order. Every op has exactly one inverse op, so the inverse of an accepted batch never exceeds `CANVAS_OPS_MAX`.
 * Ops, patches and nodes are strict: an unknown field, or a `__proto__` key anywhere in `props`, is an error.
 */
import { CANVAS_LIMITS, CANVAS_NODE_TYPES, type Canvas, type CanvasNode, type CanvasScene } from './canvases.ts';

/** The node fields an `update` may change. `props` is merged shallowly (a key's value replaces the old one); `unsetProps` deletes keys. */
export interface CanvasNodePatch {
  name?: string;
  x?: number;
  y?: number;
  w?: number;
  h?: number;
  props?: Record<string, unknown>;
  unsetProps?: string[];
}

/** A node put back by `restore`; `index` is its position in `scene.nodes` after the op. */
export interface CanvasRestoreEntry {
  node: CanvasNode;
  index: number;
}

export type CanvasOp =
  /** Insert a node (its `parentId` must exist). `index` defaults to the end. */
  | { op: 'add'; node: CanvasNode; index?: number }
  /** Remove a node and all its descendants. Its inverse is one `restore`. */
  | { op: 'remove'; id: string }
  | { op: 'update'; id: string; patch: CanvasNodePatch }
  /** Reparent (`parentId` null = top level) and/or reorder. Refuses a cycle. `index` defaults to the end. */
  | { op: 'move'; id: string; parentId: string | null; index?: number }
  /**
   * Put a whole removed subtree back in one op: `entries` is one tree in any order (exactly one root, whose parent is in the scene
   * or null; every other entry hangs below another entry), with strictly ascending `index`. Its inverse is one `remove` of the root.
   */
  | { op: 'restore'; entries: CanvasRestoreEntry[] };

/** `POST /workspaces/:id/canvases/:cid/ops`. Compare-and-swap on `baseVersion` like a save (409 `CanvasConflict`). */
export interface ApplyCanvasOpsRequest {
  baseVersion: number;
  ops: CanvasOp[];
}

/** The 200 body of `POST …/:cid/ops`: the saved canvas and the ops that undo the batch (send them with the new `baseVersion`). */
export interface ApplyCanvasOpsResponse {
  canvas: Canvas;
  inverse: CanvasOp[];
}

export const CANVAS_OPS_MAX = 500;

/** A bad op. `opIndex` is the op's position in the batch. */
export class CanvasOpError extends Error {
  readonly opIndex: number;
  constructor(opIndex: number, message: string) {
    super(`op ${opIndex}: ${message}`);
    this.name = 'CanvasOpError';
    this.opIndex = opIndex;
  }
}

const isRecord = (v: unknown): v is Record<string, unknown> => typeof v === 'object' && v !== null && !Array.isArray(v);
const NODE_ID = /^[A-Za-z0-9_.:-]+$/;
const NODE_KEYS = ['id', 'type', 'name', 'x', 'y', 'w', 'h', 'parentId', 'props'];

const strictKeys = (o: Record<string, unknown>, allowed: readonly string[], what: string, i: number) => {
  for (const k of Object.keys(o)) if (!allowed.includes(k)) throw new CanvasOpError(i, `unknown field "${k}" in ${what}`);
};
const num = (v: unknown, what: string, i: number) => {
  if (typeof v !== 'number' || !Number.isFinite(v) || Math.abs(v) > CANVAS_LIMITS.coordinate) throw new CanvasOpError(i, `${what} must be a finite number within ±${CANVAS_LIMITS.coordinate}`);
  return v;
};
const name = (v: unknown, i: number) => {
  if (typeof v !== 'string' || v.length > CANVAS_LIMITS.nodeName) throw new CanvasOpError(i, `name must be a string of at most ${CANVAS_LIMITS.nodeName} characters`);
  return v;
};
/** No `__proto__` key at any depth (JSON.parse makes it an own key; a copy would drop or misplace it). */
function cleanProps(v: unknown, i: number, depth = 0): void {
  if (depth > CANVAS_LIMITS.propsDepth || typeof v !== 'object' || v === null) return;
  if (Array.isArray(v)) return v.forEach((x) => cleanProps(x, i, depth + 1));
  for (const k of Object.keys(v)) {
    if (k === '__proto__') throw new CanvasOpError(i, 'props may not have a "__proto__" key');
    cleanProps((v as Record<string, unknown>)[k], i, depth + 1);
  }
}
function readNode(n: unknown, i: number, what: string): CanvasNode {
  if (!isRecord(n)) throw new CanvasOpError(i, `${what} must be an object`);
  strictKeys(n, NODE_KEYS, what, i);
  if (typeof n.id !== 'string' || !NODE_ID.test(n.id) || n.id.length > CANVAS_LIMITS.nodeId || n.id === '__proto__') throw new CanvasOpError(i, `${what} needs a valid id`);
  if (typeof n.type !== 'string' || !(CANVAS_NODE_TYPES as readonly string[]).includes(n.type)) throw new CanvasOpError(i, `unknown node type ${String(n.type)}`);
  if (n.parentId !== null && typeof n.parentId !== 'string') throw new CanvasOpError(i, 'parentId must be a string or null');
  if (!isRecord(n.props)) throw new CanvasOpError(i, 'props must be an object');
  cleanProps(n.props, i);
  return { id: n.id, type: n.type as CanvasNode['type'], name: name(n.name, i), x: num(n.x, 'x', i), y: num(n.y, 'y', i), w: num(n.w, 'w', i), h: num(n.h, 'h', i), parentId: n.parentId as string | null, props: n.props };
}
function checkIndex(index: unknown, max: number, i: number): number {
  if (index === undefined) return max;
  if (!Number.isInteger(index) || (index as number) < 0 || (index as number) > max) throw new CanvasOpError(i, `index must be a whole number from 0 to ${max}`);
  return index as number;
}

/**
 * Apply `ops` in order to `scene`. Pure: the input is never mutated (changed nodes are copied). Returns the new scene and the
 * ops that undo this batch (apply them in the given order; one inverse op per op). Throws `CanvasOpError` and applies nothing when
 * any op is bad. Does not check the scene's size caps (the store's `validateScene` does that on save).
 */
export function applyCanvasOps(scene: CanvasScene, ops: readonly CanvasOp[]): { scene: CanvasScene; inverse: CanvasOp[] } {
  if (!Array.isArray(ops)) throw new CanvasOpError(0, 'ops must be a list');
  if (ops.length > CANVAS_OPS_MAX) throw new CanvasOpError(0, `at most ${CANVAS_OPS_MAX} ops per batch`);
  let nodes = scene.nodes.slice();
  const inverse: CanvasOp[] = [];
  // Built once per batch and kept in step by each op (a Map, so ids like "constructor" are ordinary keys).
  const byId = new Map<string, CanvasNode>(nodes.map((n) => [n.id, n]));
  const kids = new Map<string | null, Set<string>>();
  const link = (n: CanvasNode) => (kids.get(n.parentId) ?? kids.set(n.parentId, new Set()).get(n.parentId)!).add(n.id);
  const unlink = (n: CanvasNode) => kids.get(n.parentId)?.delete(n.id);
  nodes.forEach(link);

  /** Does `candidate` equal `id` or sit below it? */
  const isWithin = (candidate: string | null, id: string): boolean => {
    for (let cur = candidate, hops = 0; cur !== null && hops <= byId.size; hops++) {
      if (cur === id) return true;
      cur = byId.get(cur)?.parentId ?? null;
    }
    return false;
  };

  ops.forEach((op, i) => {
    if (!isRecord(op)) throw new CanvasOpError(i, 'not an object');
    const find = (id: unknown): CanvasNode => {
      const n = typeof id === 'string' ? byId.get(id) : undefined;
      if (!n) throw new CanvasOpError(i, `no node ${String(id)}`);
      return n;
    };
    const parentOk = (p: unknown) => {
      if (p !== null && !(typeof p === 'string' && byId.has(p))) throw new CanvasOpError(i, `parent ${String(p)} does not exist`);
    };
    switch (op.op) {
      case 'add': {
        strictKeys(op, ['op', 'node', 'index'], 'add', i);
        const node = readNode(op.node, i, 'node');
        if (byId.has(node.id)) throw new CanvasOpError(i, `node ${node.id} already exists`);
        parentOk(node.parentId);
        nodes.splice(checkIndex(op.index, nodes.length, i), 0, node);
        byId.set(node.id, node);
        link(node);
        inverse.unshift({ op: 'remove', id: node.id });
        break;
      }
      case 'remove': {
        strictKeys(op, ['op', 'id'], 'remove', i);
        const root = find(op.id);
        const doomed = new Set<string>([root.id]);
        for (const id of doomed) for (const k of kids.get(id) ?? []) doomed.add(k);
        const entries: CanvasRestoreEntry[] = [];
        const kept: CanvasNode[] = [];
        for (const n of nodes) {
          if (!doomed.has(n.id)) kept.push(n);
          else entries.push({ node: n, index: entries.length + kept.length });
        }
        // `index` is the node's original position, so the entries are ascending and `restore` merges them back in one pass.
        for (const id of doomed) {
          const n = byId.get(id)!;
          unlink(n);
          kids.delete(id);
          byId.delete(id);
        }
        nodes = kept;
        inverse.unshift({ op: 'restore', entries });
        break;
      }
      case 'update': {
        strictKeys(op, ['op', 'id', 'patch'], 'update', i);
        const n = find(op.id);
        const p = op.patch;
        if (!isRecord(p)) throw new CanvasOpError(i, 'patch must be an object');
        strictKeys(p, ['name', 'x', 'y', 'w', 'h', 'props', 'unsetProps'], 'patch', i);
        const next: CanvasNode = { ...n, props: { ...n.props } };
        const back: CanvasNodePatch = {};
        if (p.name !== undefined) ((back.name = n.name), (next.name = name(p.name, i)));
        for (const k of ['x', 'y', 'w', 'h'] as const) if (p[k] !== undefined) ((back[k] = n[k]), (next[k] = num(p[k], k, i)));
        const touched = new Set<string>();
        const remember = (k: string) => {
          if (touched.has(k)) return;
          touched.add(k);
          if (Object.hasOwn(n.props, k)) (back.props ??= {})[k] = n.props[k];
          else (back.unsetProps ??= []).push(k);
        };
        if (p.props !== undefined) {
          if (!isRecord(p.props)) throw new CanvasOpError(i, 'props must be an object');
          cleanProps(p.props, i);
          for (const [k, v] of Object.entries(p.props)) (remember(k), (next.props[k] = v));
        }
        if (p.unsetProps !== undefined) {
          if (!Array.isArray(p.unsetProps) || p.unsetProps.some((k) => typeof k !== 'string' || k === '__proto__')) throw new CanvasOpError(i, 'unsetProps must be a list of keys');
          for (const k of p.unsetProps as string[]) (remember(k), delete next.props[k]);
        }
        nodes[nodes.indexOf(n)] = next;
        byId.set(n.id, next);
        inverse.unshift({ op: 'update', id: n.id, patch: back });
        break;
      }
      case 'move': {
        strictKeys(op, ['op', 'id', 'parentId', 'index'], 'move', i);
        const n = find(op.id);
        const to = op.parentId as string | null;
        parentOk(to);
        if (isWithin(to, n.id)) throw new CanvasOpError(i, 'a node cannot move into itself');
        const from = nodes.indexOf(n);
        nodes.splice(from, 1);
        const moved: CanvasNode = { ...n, parentId: to };
        nodes.splice(checkIndex(op.index, nodes.length, i), 0, moved);
        unlink(n);
        byId.set(n.id, moved);
        link(moved);
        inverse.unshift({ op: 'move', id: n.id, parentId: n.parentId, index: from });
        break;
      }
      case 'restore': {
        strictKeys(op, ['op', 'entries'], 'restore', i);
        if (!Array.isArray(op.entries) || op.entries.length === 0) throw new CanvasOpError(i, 'entries must be a non-empty list');
        const total = nodes.length + op.entries.length;
        const ids = new Set<string>();
        let last = -1;
        const entries = op.entries.map((e: unknown) => {
          if (!isRecord(e)) throw new CanvasOpError(i, 'entry must be an object');
          strictKeys(e, ['node', 'index'], 'entry', i);
          const node = readNode(e.node, i, 'node');
          if (!Number.isInteger(e.index) || (e.index as number) <= last || (e.index as number) >= total) throw new CanvasOpError(i, `entry index must be a whole number, ascending, below ${total}`);
          last = e.index as number;
          if (byId.has(node.id) || ids.has(node.id)) throw new CanvasOpError(i, `node ${node.id} already exists`);
          ids.add(node.id);
          return { node, index: last };
        });
        // One tree: a single root (parent in the scene or null) from which every entry is reachable (so no cycles).
        const below = new Map<string, string[]>();
        const roots: CanvasNode[] = [];
        for (const { node } of entries) {
          if (node.parentId !== null && ids.has(node.parentId)) (below.get(node.parentId) ?? below.set(node.parentId, []).get(node.parentId)!).push(node.id);
          else roots.push(node);
        }
        if (roots.length !== 1) throw new CanvasOpError(i, 'entries must be one tree with a single root');
        const root = roots[0]!;
        parentOk(root.parentId);
        const reach = new Set<string>([root.id]);
        for (const id of reach) for (const k of below.get(id) ?? []) reach.add(k);
        if (reach.size !== entries.length) throw new CanvasOpError(i, 'entries must be one tree (a cycle or a detached node)');
        // Merge by final position: ascending indexes make this one pass.
        const merged: CanvasNode[] = new Array(total);
        let cur = 0;
        let e = 0;
        for (let pos = 0; pos < total; pos++) merged[pos] = (e < entries.length && entries[e]!.index === pos ? entries[e++]!.node : nodes[cur++])!;
        nodes = merged;
        for (const { node } of entries) {
          byId.set(node.id, node);
          link(node);
        }
        inverse.unshift({ op: 'remove', id: root.id });
        break;
      }
      default:
        throw new CanvasOpError(i, `unknown op ${String((op as { op?: unknown }).op)}`);
    }
  });
  return { scene: { ...scene, nodes }, inverse };
}
