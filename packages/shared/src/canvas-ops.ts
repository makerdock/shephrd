/**
 * Canvas edit operations (Figma-like D2): one op list that the page's gestures, undo/redo and the server all speak, and a pure,
 * headless `applyCanvasOps` that runs it on a `CanvasScene` (no DOM, no store). `applyCanvasOps` returns the new scene and the
 * inverse ops, so undo is "apply the inverse"; a batch is atomic (any bad op rejects the whole batch). Server entry point (behind
 * `SHEPHRD_CANVAS_SCHEMA_V2`): `POST /workspaces/:id/canvases/:cid/ops` (docs/API.md). Swift mirror: `Models/CanvasOps.swift`.
 *
 * `index` is a position in `scene.nodes` (the paint order, first = bottom) as it is AFTER the op, so an op and its inverse
 * restore the same order.
 */
import { CANVAS_LIMITS, CANVAS_NODE_TYPES, type CanvasNode, type CanvasScene } from './canvases.ts';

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

export type CanvasOp =
  /** Insert a node (its `parentId` must exist). `index` defaults to the end. */
  | { op: 'add'; node: CanvasNode; index?: number }
  /** Remove a node and all its descendants. */
  | { op: 'remove'; id: string }
  | { op: 'update'; id: string; patch: CanvasNodePatch }
  /** Reparent (`parentId` null = top level) and/or reorder. Refuses a cycle. `index` defaults to the end. */
  | { op: 'move'; id: string; parentId: string | null; index?: number };

/** `POST /workspaces/:id/canvases/:cid/ops`. Compare-and-swap on `baseVersion` like a save (409 `CanvasConflict`). */
export interface ApplyCanvasOpsRequest {
  baseVersion: number;
  ops: CanvasOp[];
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
const num = (v: unknown, what: string, i: number) => {
  if (typeof v !== 'number' || !Number.isFinite(v) || Math.abs(v) > CANVAS_LIMITS.coordinate) throw new CanvasOpError(i, `${what} must be a finite number within ±${CANVAS_LIMITS.coordinate}`);
  return v;
};
const name = (v: unknown, i: number) => {
  if (typeof v !== 'string' || v.length > CANVAS_LIMITS.nodeName) throw new CanvasOpError(i, `name must be a string of at most ${CANVAS_LIMITS.nodeName} characters`);
  return v;
};

/** Does `candidate` equal `id` or sit below it? */
function isWithin(byId: Map<string, CanvasNode>, candidate: string | null, id: string): boolean {
  for (let cur = candidate, hops = 0; cur !== null && hops <= byId.size; hops++) {
    if (cur === id) return true;
    cur = byId.get(cur)?.parentId ?? null;
  }
  return false;
}

function clampIndex(index: unknown, length: number, i: number): number {
  if (index === undefined) return length;
  if (!Number.isInteger(index) || (index as number) < 0 || (index as number) > length) throw new CanvasOpError(i, `index must be a whole number from 0 to ${length}`);
  return index as number;
}

/**
 * Apply `ops` in order to `scene`. Pure: the input is never mutated (changed nodes are copied). Returns the new scene and the ops
 * that undo this batch (apply them in the given order). Throws `CanvasOpError` and applies nothing when any op is bad. Does not
 * check the scene's size caps (the store's `validateScene` does that on save).
 */
export function applyCanvasOps(scene: CanvasScene, ops: readonly CanvasOp[]): { scene: CanvasScene; inverse: CanvasOp[] } {
  if (ops.length > CANVAS_OPS_MAX) throw new CanvasOpError(0, `at most ${CANVAS_OPS_MAX} ops per batch`);
  let nodes = scene.nodes.slice();
  const inverse: CanvasOp[] = [];
  const byId = () => new Map(nodes.map((n) => [n.id, n]));

  ops.forEach((op, i) => {
    if (!isRecord(op)) throw new CanvasOpError(i, 'not an object');
    const map = byId();
    const find = (id: unknown): CanvasNode => {
      const n = typeof id === 'string' ? map.get(id) : undefined;
      if (!n) throw new CanvasOpError(i, `no node ${String(id)}`);
      return n;
    };
    switch (op.op) {
      case 'add': {
        const n = op.node;
        if (!isRecord(n) || typeof n.id !== 'string' || !CANVAS_ID_PATTERN_NODE.test(n.id) || n.id.length > CANVAS_LIMITS.nodeId) throw new CanvasOpError(i, 'node needs a valid id');
        if (map.has(n.id)) throw new CanvasOpError(i, `node ${n.id} already exists`);
        if (!(CANVAS_NODE_TYPES as readonly string[]).includes(n.type)) throw new CanvasOpError(i, `unknown node type ${String(n.type)}`);
        if (n.parentId !== null && !(typeof n.parentId === 'string' && map.has(n.parentId))) throw new CanvasOpError(i, `parent ${String(n.parentId)} does not exist`);
        if (!isRecord(n.props)) throw new CanvasOpError(i, 'props must be an object');
        const node: CanvasNode = { id: n.id, type: n.type, name: name(n.name, i), x: num(n.x, 'x', i), y: num(n.y, 'y', i), w: num(n.w, 'w', i), h: num(n.h, 'h', i), parentId: n.parentId, props: n.props };
        const at = clampIndex(op.index, nodes.length, i);
        nodes.splice(at, 0, node);
        inverse.unshift({ op: 'remove', id: node.id });
        break;
      }
      case 'remove': {
        const root = find(op.id);
        const doomed = new Set<string>([root.id]);
        // Parents may come after children in `nodes`, so walk until nothing new is found.
        for (let grew = true; grew; ) {
          grew = false;
          for (const n of nodes) if (n.parentId !== null && doomed.has(n.parentId) && !doomed.has(n.id)) (doomed.add(n.id), (grew = true));
        }
        // Re-add parent first (an add needs its parent), each at the place it held among the nodes present by then.
        const present = new Set(nodes.filter((n) => !doomed.has(n.id)).map((n) => n.id));
        const restore: CanvasOp[] = [];
        for (let left = nodes.filter((n) => doomed.has(n.id)); left.length; ) {
          const next = left.find((n) => n.parentId === null || present.has(n.parentId))!;
          let at = 0;
          for (const o of nodes) {
            if (o.id === next.id) break;
            if (present.has(o.id)) at++;
          }
          restore.push({ op: 'add', node: next, index: at });
          present.add(next.id);
          left = left.filter((n) => n !== next);
        }
        inverse.unshift(...restore);
        nodes = nodes.filter((n) => !doomed.has(n.id));
        break;
      }
      case 'update': {
        const n = find(op.id);
        const p = op.patch;
        if (!isRecord(p)) throw new CanvasOpError(i, 'patch must be an object');
        const next: CanvasNode = { ...n, props: { ...n.props } };
        const back: CanvasNodePatch = {};
        if (p.name !== undefined) ((back.name = n.name), (next.name = name(p.name, i)));
        for (const k of ['x', 'y', 'w', 'h'] as const) if (p[k] !== undefined) ((back[k] = n[k]), (next[k] = num(p[k], k, i)));
        if (p.props !== undefined) {
          if (!isRecord(p.props)) throw new CanvasOpError(i, 'props must be an object');
          back.props = {};
          for (const [k, v] of Object.entries(p.props)) {
            if (Object.hasOwn(n.props, k)) back.props[k] = n.props[k];
            else (back.unsetProps ??= []).push(k);
            next.props[k] = v;
          }
        }
        if (p.unsetProps !== undefined) {
          if (!Array.isArray(p.unsetProps) || p.unsetProps.some((k) => typeof k !== 'string')) throw new CanvasOpError(i, 'unsetProps must be a list of keys');
          for (const k of p.unsetProps) {
            if (Object.hasOwn(n.props, k) && !(k in (back.props ?? {}))) (back.props ??= {})[k] = n.props[k];
            delete next.props[k];
          }
        }
        nodes[nodes.indexOf(n)] = next;
        inverse.unshift({ op: 'update', id: n.id, patch: back });
        break;
      }
      case 'move': {
        const n = find(op.id);
        if (op.parentId !== null && !(typeof op.parentId === 'string' && map.has(op.parentId))) throw new CanvasOpError(i, `parent ${String(op.parentId)} does not exist`);
        if (isWithin(map, op.parentId, n.id)) throw new CanvasOpError(i, 'a node cannot move into itself');
        const from = nodes.indexOf(n);
        nodes.splice(from, 1);
        const at = clampIndex(op.index, nodes.length, i);
        nodes.splice(at, 0, { ...n, parentId: op.parentId });
        inverse.unshift({ op: 'move', id: n.id, parentId: n.parentId, index: from });
        break;
      }
      default:
        throw new CanvasOpError(i, `unknown op ${String((op as { op?: unknown }).op)}`);
    }
  });
  return { scene: { ...scene, nodes }, inverse };
}

const CANVAS_ID_PATTERN_NODE = /^[A-Za-z0-9_.:-]+$/;
