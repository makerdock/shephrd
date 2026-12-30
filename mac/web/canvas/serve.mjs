// A static server for a built canvas folder, with the headers the Mac app's host must send (README "Serving"):
// the CSP, `application/wasm`, immutable caching for the content-hashed files. Used by dev.mjs and the e2e.
import { createServer } from 'node:http';
import { readFileSync, existsSync, statSync } from 'node:fs';
import { join, extname } from 'node:path';

export const CSP = "default-src 'none'; script-src 'self' 'wasm-unsafe-eval'; style-src 'self' 'unsafe-inline'; img-src 'self' data: blob:; font-src 'self' data:; connect-src 'self'";
const TYPES = { '.html': 'text/html; charset=utf-8', '.js': 'text/javascript', '.wasm': 'application/wasm', '.ttf': 'font/ttf', '.json': 'application/json', '.md': 'text/markdown' };

/** `inject` (dev only): markup put before the page's module script, e.g. the stand-in host. `log(path, status)` sees every request. */
export function serve(dir, { port = 0, inject = '', onRequest, standin } = {}) {
  const srv = createServer((req, res) => {
    let p = new URL(req.url, 'http://x').pathname;
    if (standin && p.startsWith('/__host/')) return standinRoute(standin, p, req, res); // tests only: the stand-in canvas server
    if (p === '/') p = '/index.html';
    const f = join(dir, p);
    const ok = !p.includes('..') && existsSync(f) && statSync(f).isFile();
    onRequest?.(p, ok ? 200 : 404);
    if (!ok) { res.writeHead(404); return res.end(); }
    const hashed = /^\/[A-Za-z0-9_.]+-(?=[a-z0-9]*\d)[a-z0-9]{8,}\.[a-z0-9]+$/i.test(p); // the host's isContentHashed rule
    res.writeHead(200, { 'content-type': TYPES[extname(p)] || 'application/octet-stream', 'content-security-policy': CSP, 'x-content-type-options': 'nosniff', 'cache-control': hashed ? 'public, max-age=31536000, immutable' : 'no-cache' });
    let body = readFileSync(f);
    if (p === '/index.html' && inject) body = body.toString().replace('<script type="module"', inject + '\n<script type="module"');
    res.end(body);
  });
  return new Promise((resolve) => srv.listen(port, () => resolve({ srv, port: srv.address().port, close: () => new Promise((r) => srv.close(r)) })));
}

/** `/__host/{ops,canvas,foreign,reset,state}` over a `standinServer()` (standin-ops.mjs): what the Mac host relays to the real server. */
function standinRoute(st, p, req, res) {
  let raw = '';
  req.on('data', (c) => { raw += c; });
  req.on('end', () => {
    const reply = (status, body) => { res.writeHead(200, { 'content-type': 'application/json' }); res.end(JSON.stringify({ status, body })); };
    try {
      const b = raw ? JSON.parse(raw) : {};
      if (p === '/__host/ops') { const r = st.post(b.baseVersion, b.ops); return reply(r.status, r.body); }
      if (p === '/__host/canvas') { const r = st.fetch(); return reply(r.status, r.body); }
      if (p === '/__host/foreign') { st.foreign(b.ops); return reply(200, { version: st.version }); }
      if (p === '/__host/reset') { Object.assign(st, { scene: { ...b.scene, schemaVersion: 2 }, version: b.version ?? 1, calls: [], enabled: true, down: false }); return reply(200, st.canvas()); }
      if (p === '/__host/state') { return reply(200, { version: st.version, scene: st.scene, calls: st.calls }); }
    } catch (e) { return reply(0, { error: String(e.message || e) }); }
    reply(404, { error: 'no such stand-in route' });
  });
}
