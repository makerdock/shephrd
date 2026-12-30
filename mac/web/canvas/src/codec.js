// The scene format (schemaVersion 1) and its strict codec. The same shape is the server's `CanvasScene`
// (packages/shared): { schemaVersion: 1, version?, nodes: [{ id, type, name, x, y, w, h, parentId, props }] }.
// Array order is z-order (and sibling order): a later node draws above an earlier one. Coordinates are relative to the
// parent (root nodes: the canvas). `props` is open: known keys are drawn, unknown keys round-trip untouched.
export const SCHEMA_VERSION = 1;
/** What `parseScene` reads: v2 (the server's SHEPHRD_CANVAS_SCHEMA_V2) only adds optional fields and node types; the page still writes v1. */
export const READ_VERSIONS = [1, 2];
export const TYPES = ['FRAME', 'TEXT', 'IMAGE', 'RECT', 'VECTOR', 'GROUP', 'BOOLEAN', 'ELLIPSE', 'STAR', 'POLYGON', 'LINE'];
export const MAX_NODES = 20000;

export class SceneError extends Error {}

const isObj = (v) => v !== null && typeof v === 'object' && !Array.isArray(v);
const num = (v, d, what) => {
  if (v === undefined || v === null) return d;
  if (typeof v !== 'number' || !Number.isFinite(v)) throw new SceneError(`${what} must be a finite number`);
  return v;
};

const KNOWN = new Set(['schemaVersion', 'version', 'nodes']);
/** Top-level fields beside the nodes (v2: pages, styles, variables, and anything later), kept verbatim so a save writes them back. */
export function sceneExtras(raw) {
  const out = {};
  if (isObj(raw)) for (const k of Object.keys(raw)) if (!KNOWN.has(k) && k !== '__proto__') out[k] = raw[k];
  return out;
}

const NODE_KNOWN = new Set(['id', 'type', 'name', 'x', 'y', 'w', 'h', 'parentId', 'props']);
/** Node-level fields the page does not know (a later format), by node id, kept verbatim so a save writes them back. */
export function nodeExtras(rawNodes) {
  const out = new Map();
  if (!Array.isArray(rawNodes)) return out;
  for (const n of rawNodes) {
    if (!isObj(n) || typeof n.id !== 'string') continue;
    let extra = null;
    for (const k of Object.keys(n)) if (!NODE_KNOWN.has(k) && k !== '__proto__') (extra ??= {})[k] = n[k];
    if (extra) out.set(n.id, extra);
  }
  return out;
}
/** `{ schemaVersion, extra, nodeExtra }` for a raw scene: what `serializeScene` needs to write it back without losing anything. */
export function sceneMetaOf(raw) {
  return { schemaVersion: raw.schemaVersion, extra: sceneExtras(raw), nodeExtra: nodeExtras(raw.nodes) };
}

/** Parses scene JSON (a string or an object) into `{ nodes, version, schemaVersion, extra }`; throws `SceneError` on anything malformed. */
export function parseScene(input) {
  let raw = input;
  if (typeof input === 'string') {
    try { raw = JSON.parse(input); } catch { throw new SceneError('scene is not valid JSON'); }
  }
  if (!isObj(raw)) throw new SceneError('scene must be an object');
  if (!READ_VERSIONS.includes(raw.schemaVersion)) throw new SceneError(`unsupported schemaVersion ${JSON.stringify(raw.schemaVersion)}`);
  if (!Array.isArray(raw.nodes)) throw new SceneError('nodes must be an array');
  if (raw.nodes.length > MAX_NODES) throw new SceneError(`too many nodes (${raw.nodes.length})`);
  const version = raw.version === undefined ? 0 : num(raw.version, 0, 'version');
  const seen = new Set();
  const nodes = raw.nodes.map((n, i) => {
    const at = `nodes[${i}]`;
    if (!isObj(n)) throw new SceneError(`${at} must be an object`);
    if (typeof n.id !== 'string' || !n.id) throw new SceneError(`${at}.id must be a non-empty string`);
    if (seen.has(n.id)) throw new SceneError(`duplicate id ${n.id}`);
    seen.add(n.id);
    if (!TYPES.includes(n.type)) throw new SceneError(`${at}.type ${JSON.stringify(n.type)} is not one of ${TYPES.join(', ')}`);
    if (n.parentId !== undefined && n.parentId !== null && typeof n.parentId !== 'string') throw new SceneError(`${at}.parentId must be a string or null`);
    if (n.props !== undefined && !isObj(n.props)) throw new SceneError(`${at}.props must be an object`);
    return {
      id: n.id, type: n.type, name: typeof n.name === 'string' ? n.name : n.type.toLowerCase(),
      x: num(n.x, 0, `${at}.x`), y: num(n.y, 0, `${at}.y`),
      w: Math.max(0, num(n.w, 0, `${at}.w`)), h: Math.max(0, num(n.h, 0, `${at}.h`)),
      parentId: n.parentId ?? null, props: n.props ? { ...n.props } : {},
    };
  });
  // Orphans (a parent that is missing) and cycles become root nodes rather than losing the node.
  const byId = new Map(nodes.map((n) => [n.id, n]));
  for (const n of nodes) {
    if (n.parentId !== null && !byId.has(n.parentId)) n.parentId = null;
    if (n.parentId === n.id) n.parentId = null;
  }
  for (const n of nodes) {
    const trail = new Set([n.id]);
    for (let p = n.parentId === null ? null : byId.get(n.parentId); p; p = p.parentId === null ? null : byId.get(p.parentId)) {
      if (trail.has(p.id)) { n.parentId = null; break; }
      trail.add(p.id);
    }
  }
  return { nodes, version, ...sceneMetaOf(raw) };
}

/**
 * The wire object for a node list (key order fixed so two saves of the same scene are byte-identical). `meta` ({ schemaVersion, extra }
 * from `parseScene`) keeps a v2 scene v2 with its pages, styles and variables: a save never downgrades a scene or drops a field.
 */
export function serializeScene(nodes, version = 0, meta = null) {
  const more = meta?.nodeExtra;
  const out = { schemaVersion: meta?.schemaVersion ?? SCHEMA_VERSION, nodes: nodes.map((n) => ({
    ...(more?.get(n.id)),
    id: n.id, type: n.type, name: n.name, x: n.x, y: n.y, w: n.w, h: n.h, parentId: n.parentId, props: n.props,
  })) };
  if (meta?.extra) Object.assign(out, meta.extra);
  if (version) out.version = version;
  return out;
}
