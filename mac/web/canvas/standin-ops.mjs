// A stand-in for `POST /workspaces/:id/canvases/:cid/ops` and the canvas read, for the page's tests and e2e (not shipped). It runs the
// real shared `applyCanvasOps` with the server's rules: compare-and-swap on `baseVersion` (409 + currentVersion), 400 for a bad op,
// 200 `{ canvas, inverse }`. `foreign(ops)` is somebody else's edit (bumps the version behind the page's back).
import { applyCanvasOps, CanvasOpError } from '../../../packages/shared/src/canvas-ops.ts';

export function standinServer(scene = { schemaVersion: 2, nodes: [] }, version = 1) {
  const s = { scene: { ...scene, schemaVersion: 2 }, version, calls: [], enabled: true, down: false };
  const canvas = () => ({ id: 'c1', name: 'Canvas', version: s.version, scene: structuredClone(s.scene) });
  s.canvas = canvas;
  s.post = (baseVersion, ops) => {
    s.calls.push({ baseVersion, ops });
    if (s.down) throw new Error('network down');
    if (!s.enabled) return { status: 404, body: { error: 'canvas edit ops are not enabled' } };
    if (baseVersion !== s.version) return { status: 409, body: { error: `stale baseVersion ${baseVersion}`, currentVersion: s.version } };
    if (!Array.isArray(ops) || !ops.length) return { status: 400, body: { error: 'ops must be a non-empty list' } };
    try {
      const out = applyCanvasOps(s.scene, ops);
      s.scene = out.scene; s.version++;
      return { status: 200, body: { canvas: canvas(), inverse: out.inverse } };
    } catch (e) {
      if (e instanceof CanvasOpError) return { status: 400, body: { error: e.message } };
      throw e;
    }
  };
  s.fetch = () => { if (s.down) throw new Error('network down'); return { status: 200, body: canvas() }; };
  s.foreign = (ops) => { const out = applyCanvasOps(s.scene, ops); s.scene = out.scene; s.version++; };
  return s;
}
