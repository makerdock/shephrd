import { createHash, randomBytes } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import {
  CANVAS_ID_PATTERN,
  CANVAS_FIGMA_LIMITS,
  CANVAS_LIMITS,
  CANVAS_NODE_TYPES,
  CANVAS_SCHEMA_VERSIONS,
  CanvasOpError,
  applyCanvasOps,
  migrateScene,
  type ApplyCanvasOpsResponse,
  type Canvas,
  type CanvasAsset,
  type CanvasNode,
  type CanvasOp,
  type CanvasScene,
  type CanvasSource,
  type CanvasSummary,
  type CanvasVersion,
} from '@shephrd/shared';
import { config } from '../config.ts';
import { db, parseJson } from '../store/db.ts';

/**
 * Design canvases on disk and in SQLite. A canvas is a versioned scene (`<dataDir>/canvases/<workspaceId>/<id>/v<N>/scene.json`)
 * plus content-addressed images (`assets/<sha256>.<ext>`). The row (table `canvases`) holds the metadata as JSON, the table
 * `canvas_versions` one line per kept version (the last 50). Writes are compare-and-swap on the version: a stale
 * `baseVersion` is a 409 that carries the current one.
 *
 * Node text (`name`, `props`) is untrusted data that agents read later: it is validated for shape and size only, never
 * interpreted (no template, no path, no URL is derived from it).
 */

db.exec(`
  CREATE TABLE IF NOT EXISTS canvases (
    id TEXT PRIMARY KEY,
    workspace_id TEXT NOT NULL,
    name TEXT NOT NULL,
    version INTEGER NOT NULL,
    updated_at INTEGER NOT NULL,
    json TEXT NOT NULL
  );
  CREATE INDEX IF NOT EXISTS canvases_ws ON canvases (workspace_id, updated_at);
  CREATE TABLE IF NOT EXISTS canvas_versions (
    canvas_id TEXT NOT NULL,
    version INTEGER NOT NULL,
    created_at INTEGER NOT NULL,
    author TEXT NOT NULL,
    bytes INTEGER NOT NULL,
    PRIMARY KEY (canvas_id, version)
  );
`);

const envInt = (k: string, d: number) => {
  const n = Number(process.env[k]);
  return Number.isFinite(n) && n > 0 ? Math.floor(n) : d;
};
/** Read once at import, like the artifact limits. */
export const LIMITS = {
  sceneBytes: envInt('SHEPHRD_CANVAS_MAX_SCENE_BYTES', 5 * 1024 * 1024),
  assetBytes: envInt('SHEPHRD_CANVAS_MAX_ASSET_BYTES', 10 * 1024 * 1024),
  nodes: envInt('SHEPHRD_CANVAS_MAX_NODES', 5000),
};

/**
 * `schemaV2`: new scenes are written as v2 and every read upgrades v1 in memory (`migrateScene`). Off (default) until the Mac page that
 * understands v2 ships: an older page refuses `schemaVersion: 2`, so with the flag off scenes keep the version they arrive with.
 * Files already on disk are never rewritten either way. Mutable so tests can flip it.
 */
export const FLAGS = { schemaV2: process.env.SHEPHRD_CANVAS_SCHEMA_V2 === '1' };

export class CanvasError extends Error {
  status: number;
  /** Set on a 409: the version the canvas is at now. */
  currentVersion?: number;
  constructor(status: number, message: string, currentVersion?: number) {
    super(message);
    this.status = status;
    this.currentVersion = currentVersion;
  }
}

export const isCanvasId = (id: string) => CANVAS_ID_PATTERN.test(id);
const newId = () => `cnv-${randomBytes(6).toString('hex')}`;
const isInside = (p: string, root: string) => p === root || p.startsWith(root.endsWith(path.sep) ? root : root + path.sep);

export function canvasesDir(workspaceId: string): string {
  if (!/^[\w.:-]+$/.test(workspaceId)) throw new CanvasError(400, `bad workspace id ${workspaceId}`);
  return path.join(config.dataDir, 'canvases', workspaceId.replace(/:/g, '_'));
}
export const canvasDir = (c: Pick<CanvasSummary, 'id' | 'workspaceId'>) => path.join(canvasesDir(c.workspaceId), c.id);

// ---- Scene validation ---------------------------------------------------------------------------

const NODE_KEYS = new Set(['id', 'type', 'name', 'x', 'y', 'w', 'h', 'parentId', 'props']);
const NODE_ID = /^[\w.:-]+$/;
const EXTRA_LISTS = ['pages', 'styles', 'variables'] as const;
const MAX_EXTRA = 1000;

const bad = (msg: string): never => {
  throw new CanvasError(400, msg);
};
const isPlain = (v: unknown): v is Record<string, unknown> => !!v && typeof v === 'object' && !Array.isArray(v) && Object.getPrototypeOf(v) === Object.prototype;

/** `props` must be plain JSON: objects, arrays, strings, finite numbers, booleans, null, nested at most `propsDepth` deep. */
function checkJson(v: unknown, depth: number, where: string): void {
  if (v === null || typeof v === 'string' || typeof v === 'boolean') return;
  if (typeof v === 'number') {
    if (!Number.isFinite(v)) bad(`${where}: numbers must be finite`);
    return;
  }
  if (depth > CANVAS_LIMITS.propsDepth) bad(`${where}: nested more than ${CANVAS_LIMITS.propsDepth} levels`);
  if (Array.isArray(v)) return v.forEach((x) => checkJson(x, depth + 1, where));
  if (isPlain(v)) return Object.values(v).forEach((x) => checkJson(x, depth + 1, where));
  bad(`${where}: only plain JSON values`);
}

/**
 * Validate a scene body and return it in canonical form (known fields only, in a fixed order). Rejects unknown fields at
 * the top level and on nodes, a wrong `schemaVersion`, more than `LIMITS.nodes` nodes, duplicate ids, a `parentId`
 * that doesn't exist or makes a cycle, and a scene whose JSON is over `LIMITS.sceneBytes`. Throws `CanvasError(400|413)`.
 */
export function validateScene(raw: unknown, caps: { nodes: number; sceneBytes: number } = LIMITS): { scene: CanvasScene; json: string; bytes: number } {
  if (!isPlain(raw)) bad('scene must be an object');
  const s = raw as Record<string, unknown>;
  for (const k of Object.keys(s)) if (k !== 'schemaVersion' && k !== 'nodes' && !EXTRA_LISTS.includes(k as never)) bad(`scene: unknown field "${k}"`);
  if (!CANVAS_SCHEMA_VERSIONS.includes(s.schemaVersion as never)) bad(`scene.schemaVersion must be ${CANVAS_SCHEMA_VERSIONS.join(' or ')}`);
  const extras: Partial<Record<(typeof EXTRA_LISTS)[number], Record<string, unknown>[]>> = {};
  for (const k of EXTRA_LISTS) {
    if (s[k] === undefined) continue;
    if (s.schemaVersion !== 2) bad(`scene.${k} needs schemaVersion 2`);
    const l = s[k];
    if (!Array.isArray(l) || l.length > MAX_EXTRA) bad(`scene.${k} must be a list of at most ${MAX_EXTRA}`);
    const ids = new Set<string>();
    (l as unknown[]).forEach((e, i) => {
      if (!isPlain(e) || typeof e.id !== 'string' || !NODE_ID.test(e.id) || e.id.length > CANVAS_LIMITS.nodeId) return bad(`scene.${k}[${i}] must be an object with an id`);
      if (ids.has(e.id)) bad(`scene.${k}[${i}]: duplicate id "${e.id}"`);
      ids.add(e.id);
      checkJson(e, 0, `scene.${k}[${i}]`);
    });
    extras[k] = l as Record<string, unknown>[];
  }
  if (!Array.isArray(s.nodes)) bad('scene.nodes must be a list');
  const list = s.nodes as unknown[];
  if (list.length > caps.nodes) throw new CanvasError(413, `a scene holds at most ${caps.nodes} nodes`);

  const nodes: CanvasNode[] = [];
  const byId = new Map<string, CanvasNode>();
  list.forEach((n, i) => {
    const at = `nodes[${i}]`;
    if (!isPlain(n)) return bad(`${at} must be an object`);
    const o = n as Record<string, unknown>;
    for (const k of Object.keys(o)) if (!NODE_KEYS.has(k)) bad(`${at}: unknown field "${k}"`);
    const id = o.id;
    if (typeof id !== 'string' || id.length > CANVAS_LIMITS.nodeId || !NODE_ID.test(id)) return bad(`${at}.id must be 1–${CANVAS_LIMITS.nodeId} of letters, digits, _ . : -`);
    if (byId.has(id)) bad(`${at}: duplicate id "${id}"`);
    if (!CANVAS_NODE_TYPES.includes(o.type as never)) bad(`${at}.type is one of ${CANVAS_NODE_TYPES.join(', ')}`);
    if (typeof o.name !== 'string' || o.name.length > CANVAS_LIMITS.nodeName) bad(`${at}.name must be a string of at most ${CANVAS_LIMITS.nodeName} characters`);
    for (const k of ['x', 'y', 'w', 'h'] as const) {
      const v = o[k];
      if (typeof v !== 'number' || !Number.isFinite(v) || Math.abs(v) > CANVAS_LIMITS.coordinate) bad(`${at}.${k} must be a finite number within ±${CANVAS_LIMITS.coordinate}`);
    }
    if ((o.w as number) < 0 || (o.h as number) < 0) bad(`${at}: w and h can't be negative`);
    if (o.parentId !== null && typeof o.parentId !== 'string') bad(`${at}.parentId must be a node id or null`);
    if (!isPlain(o.props)) bad(`${at}.props must be an object`);
    checkJson(o.props, 0, `${at}.props`);
    const node: CanvasNode = {
      id,
      type: o.type as CanvasNode['type'],
      name: o.name as string,
      x: o.x as number,
      y: o.y as number,
      w: o.w as number,
      h: o.h as number,
      parentId: o.parentId as string | null,
      props: o.props as Record<string, unknown>,
    };
    byId.set(id, node);
    nodes.push(node);
  });
  for (const n of nodes) {
    if (n.parentId === null) continue;
    if (!byId.has(n.parentId)) bad(`node "${n.id}": parentId "${n.parentId}" is not in the scene`);
    // Walk up: a chain longer than the node count is a cycle (this also catches parentId === id).
    let cur: CanvasNode | undefined = n;
    for (let hops = 0; cur && cur.parentId !== null; hops++) {
      if (hops > nodes.length) bad(`node "${n.id}": parentId makes a cycle`);
      cur = byId.get(cur.parentId);
    }
  }
  const scene: CanvasScene = { schemaVersion: s.schemaVersion as 1 | 2, nodes, ...extras } as CanvasScene;
  const out = FLAGS.schemaV2 ? migrateScene(scene) : scene;
  const json = JSON.stringify(out);
  const bytes = Buffer.byteLength(json);
  if (bytes > caps.sceneBytes) throw new CanvasError(413, `the scene is over ${Math.round(caps.sceneBytes / 1024)} KB`);
  return { scene: out, json, bytes };
}

export const emptyScene = (): CanvasScene => ({ schemaVersion: FLAGS.schemaV2 ? 2 : 1, nodes: [] });

export function readName(raw: unknown): string {
  if (typeof raw !== 'string' || !raw.trim()) return bad('name is required');
  const name = raw.replace(/\s+/g, ' ').trim();
  return name.length > CANVAS_LIMITS.name ? bad(`name is at most ${CANVAS_LIMITS.name} characters`) : name;
}

// ---- Rows ---------------------------------------------------------------------------------------

/** The canvas of this Workspace, or null: another Workspace's id is indistinguishable from none. */
export function getSummary(workspaceId: string, id: string): CanvasSummary | null {
  if (!isCanvasId(id)) return null;
  const row = db.prepare('SELECT json FROM canvases WHERE id = ? AND workspace_id = ?').get(id, workspaceId) as { json: string } | undefined;
  return row ? parseJson<CanvasSummary>(row.json) : null;
}

export function listCanvases(workspaceId: string, limit = 500): CanvasSummary[] {
  const rows = db.prepare('SELECT json FROM canvases WHERE workspace_id = ? ORDER BY updated_at DESC LIMIT ?').all(workspaceId, limit) as { json: string }[];
  return rows.map((r) => parseJson<CanvasSummary>(r.json));
}

export function listVersions(workspaceId: string, id: string): CanvasVersion[] | null {
  if (!getSummary(workspaceId, id)) return null;
  const rows = db
    .prepare('SELECT canvas_id, version, created_at, author, bytes FROM canvas_versions WHERE canvas_id = ? ORDER BY version DESC')
    .all(id) as { canvas_id: string; version: number; created_at: number; author: string; bytes: number }[];
  return rows.map((r) => ({ canvasId: r.canvas_id, version: r.version, createdAt: r.created_at, author: r.author, bytes: r.bytes }));
}

// ---- Files --------------------------------------------------------------------------------------

/**
 * A file inside a canvas's folder, or null. `rel` is split on `/`; `..`, `.`, dotfiles, backslashes and NULs are refused,
 * and the real path (symlinks resolved) must stay inside the canvas's real folder, which itself must stay inside the
 * canvases root: a symlink planted in `assets/` or as `v3` can't lead out.
 */
export function canvasFile(c: Pick<CanvasSummary, 'id' | 'workspaceId'>, rel: string): string | null {
  const parts = rel.split('/').filter((p) => p !== '');
  if (!parts.length || parts.some((p) => p === '..' || p === '.' || p.startsWith('.') || p.includes('\\') || p.includes('\0'))) return null;
  try {
    const root = canvasDir(c);
    const realRoot = fs.realpathSync(root);
    if (!isInside(realRoot, fs.realpathSync(path.join(config.dataDir, 'canvases')))) return null;
    const real = fs.realpathSync(path.join(root, ...parts));
    if (!isInside(real, realRoot) || !fs.statSync(real).isFile()) return null;
    return real;
  } catch {
    return null;
  }
}

/** Write `data` to `dest` through a staged file in the same folder and a rename. */
function writeStaged(dest: string, data: string | Buffer) {
  const tmp = path.join(path.dirname(dest), `.${path.basename(dest)}-${randomBytes(4).toString('hex')}.tmp`);
  try {
    fs.writeFileSync(tmp, data, { flag: 'wx' });
    fs.renameSync(tmp, dest);
  } catch (err) {
    fs.rmSync(tmp, { force: true });
    throw err;
  }
}

/** Stage `v<N>` as a folder with `scene.json`, then rename it into place. */
function writeVersion(c: Pick<CanvasSummary, 'id' | 'workspaceId'>, version: number, json: string) {
  const root = canvasDir(c);
  fs.mkdirSync(root, { recursive: true });
  const tmp = path.join(root, `.v${version}-${randomBytes(4).toString('hex')}.tmp`);
  try {
    fs.mkdirSync(tmp);
    fs.writeFileSync(path.join(tmp, 'scene.json'), json);
    fs.renameSync(tmp, path.join(root, `v${version}`));
  } catch (err) {
    fs.rmSync(tmp, { recursive: true, force: true });
    throw err;
  }
}

/** The stored scene of one version of a canvas of this Workspace. Null when it doesn't exist (or was pruned). */
export function readScene(workspaceId: string, id: string, version: number): CanvasScene | null {
  const c = getSummary(workspaceId, id);
  if (!c || !Number.isInteger(version) || version < 1) return null;
  const file = canvasFile(c, `v${version}/scene.json`);
  if (!file) return null;
  try {
    const scene = parseJson<CanvasScene>(fs.readFileSync(file, 'utf8'));
    return scene && FLAGS.schemaV2 ? migrateScene(scene) : scene;
  } catch {
    return null;
  }
}

export function getCanvas(workspaceId: string, id: string, version?: number): Canvas | null {
  const c = getSummary(workspaceId, id);
  if (!c) return null;
  const scene = readScene(workspaceId, id, version ?? c.version);
  if (!scene) return null;
  if (version === undefined || version === c.version) return { ...c, scene };
  const v = listVersions(workspaceId, id)?.find((x) => x.version === version);
  return { ...c, version, scene, nodeCount: scene.nodes.length, bytes: v?.bytes ?? c.bytes, updatedAt: v?.createdAt ?? c.updatedAt };
}

// ---- Writes -------------------------------------------------------------------------------------

const authorOf = (a: string | undefined) => (a ?? 'user').replace(/\s+/g, ' ').trim().slice(0, 80) || 'user';

/** Drop every version older than the newest `versionsKept`. */
function prune(c: Pick<CanvasSummary, 'id' | 'workspaceId'>, current: number) {
  const cutoff = current - CANVAS_LIMITS.versionsKept;
  if (cutoff < 1) return;
  const old = db.prepare('SELECT version FROM canvas_versions WHERE canvas_id = ? AND version <= ?').all(c.id, cutoff) as { version: number }[];
  db.prepare('DELETE FROM canvas_versions WHERE canvas_id = ? AND version <= ?').run(c.id, cutoff);
  for (const { version } of old) fs.rmSync(path.join(canvasDir(c), `v${version}`), { recursive: true, force: true });
}

function commit(prev: CanvasSummary | null, workspaceId: string, name: string, v: ReturnType<typeof validateScene>, author: string | undefined, now: number, source?: CanvasSource): Canvas {
  const id = prev?.id ?? newId();
  const version = (prev?.version ?? 0) + 1;
  const ref = { id, workspaceId };
  writeVersion(ref, version, v.json);
  const summary: CanvasSummary = {
    id,
    workspaceId,
    name,
    version,
    nodeCount: v.scene.nodes.length,
    bytes: v.bytes,
    createdAt: prev?.createdAt ?? now,
    updatedAt: now,
    ...((source ?? prev?.source) ? { source: (source ?? prev?.source)! } : {}),
  };
  try {
    db.exec('BEGIN IMMEDIATE');
    try {
      if (prev) {
        // The compare-and-swap itself: only the row still at `prev.version` moves.
        const r = db.prepare('UPDATE canvases SET name = ?, version = ?, updated_at = ?, json = ? WHERE id = ? AND workspace_id = ? AND version = ?').run(name, version, now, JSON.stringify(summary), id, workspaceId, prev.version);
        if (Number(r.changes) !== 1) throw new CanvasError(409, 'the canvas changed since you read it', getSummary(workspaceId, id)?.version);
      } else {
        db.prepare('INSERT INTO canvases (id, workspace_id, name, version, updated_at, json) VALUES (?, ?, ?, ?, ?, ?)').run(id, workspaceId, name, version, now, JSON.stringify(summary));
      }
      db.prepare('INSERT INTO canvas_versions (canvas_id, version, created_at, author, bytes) VALUES (?, ?, ?, ?, ?)').run(id, version, now, authorOf(author), v.bytes);
      db.exec('COMMIT');
    } catch (err) {
      db.exec('ROLLBACK');
      throw err;
    }
  } catch (err) {
    fs.rmSync(path.join(canvasDir(ref), `v${version}`), { recursive: true, force: true });
    if (!prev) fs.rmSync(canvasDir(ref), { recursive: true, force: true });
    throw err;
  }
  prune(ref, version);
  return { ...summary, scene: v.scene };
}

/** `source` is only for the server's own importers (the HTTP route never passes one); it selects the larger Figma caps. */
export function createCanvas(workspaceId: string, body: { name?: unknown; scene?: unknown }, author?: string, now = Date.now(), source?: CanvasSource): Canvas {
  canvasesDir(workspaceId);
  const name = readName(body.name);
  return commit(null, workspaceId, name, validateScene(body.scene === undefined ? emptyScene() : body.scene, source ? CANVAS_FIGMA_LIMITS : LIMITS), author, now, source);
}

/** The canvas of this Workspace imported from this Figma page, or null. */
export function findFigmaCanvas(workspaceId: string, fileKey: string, pageId: string): CanvasSummary | null {
  return listCanvases(workspaceId, 5000).find((c) => c.source?.kind === 'figma' && c.source.fileKey === fileKey && c.source.pageId === pageId) ?? null;
}

/** The compare-and-swap save: `baseVersion` must be the canvas's current version, else `CanvasError(409)` with `currentVersion`. */
export function saveCanvas(workspaceId: string, id: string, body: { baseVersion?: unknown; scene?: unknown; name?: unknown }, author?: string, now = Date.now()): Canvas {
  const prev = getSummary(workspaceId, id);
  if (!prev) throw new CanvasError(404, 'no such canvas in this Workspace');
  if (!Number.isInteger(body.baseVersion)) bad('baseVersion is required (the version you read)');
  if (body.baseVersion !== prev.version) throw new CanvasError(409, `stale baseVersion ${body.baseVersion}: the canvas is at version ${prev.version}`, prev.version);
  const v = validateScene(body.scene, prev.source ? CANVAS_FIGMA_LIMITS : LIMITS);
  return commit(prev, workspaceId, body.name === undefined ? prev.name : readName(body.name), v, author, now);
}

/**
 * Edit ops (Figma-like D2, behind `FLAGS.schemaV2`): run a batch of `CanvasOp`s on the current scene and save the result as a new version
 * (the same compare-and-swap as a save). Returns the new canvas and the inverse ops (undo). A bad op is a 400 and nothing is saved.
 */
export function applyOps(workspaceId: string, id: string, body: { baseVersion?: unknown; ops?: unknown }, author?: string, now = Date.now()): ApplyCanvasOpsResponse {
  if (!FLAGS.schemaV2) throw new CanvasError(404, 'canvas edit ops are not enabled');
  const prev = getSummary(workspaceId, id);
  if (!prev) throw new CanvasError(404, 'no such canvas in this Workspace');
  if (!Number.isInteger(body.baseVersion)) bad('baseVersion is required (the version you read)');
  if (body.baseVersion !== prev.version) throw new CanvasError(409, `stale baseVersion ${body.baseVersion}: the canvas is at version ${prev.version}`, prev.version);
  if (!Array.isArray(body.ops) || body.ops.length === 0) bad('ops must be a non-empty list');
  const cur = readScene(workspaceId, id, prev.version);
  if (!cur) throw new CanvasError(404, `version ${prev.version} is not kept`);
  let out: ReturnType<typeof applyCanvasOps>;
  try {
    out = applyCanvasOps(migrateScene(cur), body.ops as CanvasOp[]);
  } catch (e) {
    if (e instanceof CanvasOpError) bad(e.message);
    throw e;
  }
  const canvas = commit(prev, workspaceId, prev.name, validateScene(out.scene, prev.source ? CANVAS_FIGMA_LIMITS : LIMITS), author, now);
  return { canvas, inverse: out.inverse };
}

/** Save an old version's scene as a new version (history is never rewritten). */
export function restoreCanvas(workspaceId: string, id: string, body: { version?: unknown; baseVersion?: unknown }, author?: string, now = Date.now()): Canvas {
  const prev = getSummary(workspaceId, id);
  if (!prev) throw new CanvasError(404, 'no such canvas in this Workspace');
  if (!Number.isInteger(body.version) || !Number.isInteger(body.baseVersion)) bad('version and baseVersion are required');
  if (body.baseVersion !== prev.version) throw new CanvasError(409, `stale baseVersion ${body.baseVersion}: the canvas is at version ${prev.version}`, prev.version);
  const old = readScene(workspaceId, id, body.version as number);
  if (!old) throw new CanvasError(404, `version ${body.version} is not kept`);
  return commit(prev, workspaceId, prev.name, validateScene(old, prev.source ? CANVAS_FIGMA_LIMITS : LIMITS), author, now);
}

export function deleteCanvas(workspaceId: string, id: string): boolean {
  const c = getSummary(workspaceId, id);
  if (!c) return false;
  db.prepare('DELETE FROM canvas_versions WHERE canvas_id = ?').run(id);
  db.prepare('DELETE FROM canvases WHERE id = ? AND workspace_id = ?').run(id, workspaceId);
  fs.rmSync(canvasDir(c), { recursive: true, force: true });
  return true;
}

// ---- Assets -------------------------------------------------------------------------------------

const HASH = /^[0-9a-f]{64}$/;
export const isAssetHash = (h: string) => HASH.test(h);

/** Image types only, by magic bytes (never by the client's say-so; SVG is not accepted: it can carry script). */
export function sniffImage(b: Buffer): { ext: string; type: string } | null {
  if (b.length >= 8 && b.subarray(0, 8).equals(Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]))) return { ext: 'png', type: 'image/png' };
  if (b.length >= 3 && b[0] === 0xff && b[1] === 0xd8 && b[2] === 0xff) return { ext: 'jpg', type: 'image/jpeg' };
  if (b.length >= 6 && /^GIF8[79]a$/.test(b.subarray(0, 6).toString('latin1'))) return { ext: 'gif', type: 'image/gif' };
  if (b.length >= 12 && b.subarray(0, 4).toString('latin1') === 'RIFF' && b.subarray(8, 12).toString('latin1') === 'WEBP') return { ext: 'webp', type: 'image/webp' };
  return null;
}
export const IMAGE_TYPES: Record<string, string> = { png: 'image/png', jpg: 'image/jpeg', gif: 'image/gif', webp: 'image/webp' };

/** Store an image under its sha256. The path's `hash` must match the bytes. Storing the same image twice is a no-op. */
export function putAsset(workspaceId: string, id: string, hash: string, data: Buffer): CanvasAsset {
  const c = getSummary(workspaceId, id);
  if (!c) throw new CanvasError(404, 'no such canvas in this Workspace');
  if (!HASH.test(hash)) bad('the asset hash is 64 lowercase hex characters (sha256)');
  if (!data.length) bad('the asset is empty');
  if (data.length > LIMITS.assetBytes) throw new CanvasError(413, `the asset is over ${Math.round(LIMITS.assetBytes / 1024)} KB`);
  const kind = sniffImage(data);
  if (!kind) throw new CanvasError(415, 'assets are png, jpeg, gif or webp images');
  if (createHash('sha256').update(data).digest('hex') !== hash) bad('the hash is not the sha256 of the body');
  const dir = path.join(canvasDir(c), 'assets');
  fs.mkdirSync(dir, { recursive: true });
  const dest = path.join(dir, `${hash}.${kind.ext}`);
  const existing = fs.lstatSync(dest, { throwIfNoEntry: false });
  if (existing?.isSymbolicLink()) fs.rmSync(dest, { force: true }); // never write through one
  if (!existing || existing.isSymbolicLink()) writeStaged(dest, data);
  return { hash, ext: kind.ext, bytes: data.length };
}

/** The stored image for `hash` (any image extension), or null. */
export function assetFile(workspaceId: string, id: string, hash: string): { file: string; type: string } | null {
  const c = getSummary(workspaceId, id);
  if (!c || !HASH.test(hash)) return null;
  for (const [ext, type] of Object.entries(IMAGE_TYPES)) {
    const file = canvasFile(c, `assets/${hash}.${ext}`);
    if (file) return { file, type };
  }
  return null;
}

/** The importer's save: like `saveCanvas` but also moves the canvas's `source.fileVersion`. Server code only. */
export function saveImportedCanvas(workspaceId: string, id: string, baseVersion: number, scene: unknown, source: CanvasSource, author?: string, now = Date.now()): Canvas {
  const prev = getSummary(workspaceId, id);
  if (!prev?.source) throw new CanvasError(404, 'no such imported canvas in this Workspace');
  if (baseVersion !== prev.version) throw new CanvasError(409, `stale baseVersion ${baseVersion}: the canvas is at version ${prev.version}`, prev.version);
  return commit(prev, workspaceId, prev.name, validateScene(scene, CANVAS_FIGMA_LIMITS), author, now, source);
}
