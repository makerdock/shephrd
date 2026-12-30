// Dev stand-in for the Mac host (WKWebView): a webkit message handler that logs, and a sample scene on ready.
window.__canvasLog = [];
window.webkit = { messageHandlers: { canvas: { postMessage(m) {
  window.__canvasLog.push(m);
  if (m.type === 'save') { window.__lastSave = m; setTimeout(() => window.shephrdCanvas.saved(m.baseVersion + 1), 0); }
  if (m.type === 'ops' || m.type === 'refetch') relay(m);
  console.log('[canvas →host]', m.type, m.type === 'save' ? `${m.scene.nodes.length} nodes, base ${m.baseVersion}` : m);
  if (m.type === 'ready') queueMicrotask(boot);
} } } };
// Edit ops (`?ops=1`, needs serve.mjs's stand-in): relays the page's `ops` / `refetch` to the stand-in server like the Mac host would.
async function relay(m) {
  let r;
  try {
    const res = await fetch(m.type === 'ops' ? '/__host/ops' : '/__host/canvas', { method: 'POST', body: JSON.stringify({ baseVersion: m.baseVersion, ops: m.ops }) });
    r = await res.json();
  } catch (e) { r = { status: 0, body: { error: String(e) } }; }
  window.shephrdCanvas.opsResult(m.id, r.status, r.body);
}
function sample() {
  const f = (id, x, y, w, h, name, props, parentId = null) => ({ id, type: 'FRAME', name, x, y, w, h, parentId, props });
  const t = (id, parentId, x, y, text, props = {}) => ({ id, type: 'TEXT', name: 'text', x, y, w: 0, h: 0, parentId, props: { text, autoW: true, ...props } });
  return { schemaVersion: 1, nodes: [
    f('card', 0, 0, 320, 0, 'Card (auto-layout)', { fill: '#FFFFFF', radius: 16, stroke: '#DDE3E3', layout: { mode: 'VERTICAL', gap: 12, padding: 20, counter: 'STRETCH', hugH: true } }),
    { id: 'hero', type: 'RECT', name: 'Hero', x: 0, y: 0, w: 280, h: 140, parentId: 'card', props: { fill: '#1B7B80', radius: 10 } },
    t('title', 'card', 0, 0, 'Weekly digest', { fontSize: 22, fontWeight: 700 }),
    { id: 'body', type: 'TEXT', name: 'body', x: 0, y: 0, w: 280, h: 0, parentId: 'card', props: { text: 'Everything your agents shipped this week, grouped by project, with the pull requests that need a look.', fontSize: 14, color: '#5F6A6B' } },
    f('row', 0, 0, 280, 40, 'Actions', { layout: { mode: 'HORIZONTAL', gap: 8, primary: 'END', counter: 'CENTER' }, fill: null }, 'card'),
    { id: 'b1', type: 'RECT', name: 'Later', x: 0, y: 0, w: 88, h: 36, parentId: 'row', props: { fill: '#E2E8E8', radius: 18 } },
    { id: 'b2', type: 'RECT', name: 'Open', x: 0, y: 0, w: 88, h: 36, parentId: 'row', props: { fill: '#0A1112', radius: 18 } },
    f('board', 420, 0, 360, 240, 'Board', { fill: '#FFFFFF', radius: 12 }),
    { id: 'dot', type: 'RECT', name: 'Dot', x: 40, y: 40, w: 80, h: 80, parentId: 'board', props: { fill: '#F59E0B', radius: 40 } },
    { id: 'star', type: 'VECTOR', name: 'Star', x: 180, y: 50, w: 100, h: 100, parentId: 'board', props: { d: 'M12 2l3 7 7 .6-5.3 4.7 1.6 7.2L12 17.8 5.7 21.5l1.6-7.2L2 9.6 9 9z', viewBox: [24, 24], fill: '#D1343A' } },
    t('note', null, 420, 280, 'Loose text outside any frame', { fontSize: 18 }),
  ] };
}
const hsl = (h) => { const f = (n) => { const k = (n + h / 30) % 12, a = 0.4 * Math.min(0.6, 1 - 0.6); return Math.round(255 * (0.6 - a * Math.max(-1, Math.min(k - 3, 9 - k, 1)))); }; return '#' + [f(0), f(8), f(4)].map((v) => v.toString(16).padStart(2, '0')).join('').toUpperCase(); };
function stress(n) {
  const nodes = [{ id: 'f0', type: 'FRAME', name: 'Stress', x: 0, y: 0, w: 4000, h: 4000, parentId: null, props: { fill: '#FFFFFF' } }];
  for (let i = 0; i < n; i++) nodes.push(i % 5 === 0
    ? { id: 's' + i, type: 'TEXT', name: 'label', x: (i % 40) * 98 + 4, y: Math.floor(i / 40) * 150 + 4, w: 90, h: 0, parentId: 'f0', props: { text: 'Node ' + i + ' with a longish wrapped label', fontSize: 12 } }
    : { id: 's' + i, type: 'RECT', name: 'r' + i, x: (i % 40) * 98 + 4, y: Math.floor(i / 40) * 150 + 4, w: 90, h: 140, parentId: 'f0', props: { fill: hsl(i * 7 % 360), radius: 8 } });
  return { schemaVersion: 1, nodes };
}
function boot() {
  const q = new URLSearchParams(location.search);
  if (q.has('empty')) return;
  const s = q.get('stress');
  const scene = s ? stress(Number(s) || 1000) : sample();
  if (q.has('ops')) {
    fetch('/__host/reset', { method: 'POST', body: JSON.stringify({ scene, version: 1 }) }).then(() => { window.shephrdCanvas.load(scene, 1, { ops: true }); window.__opsLoaded = true; });
    return;
  }
  window.shephrdCanvas.load(scene);
  if (q.get('theme') === 'dark') window.shephrdCanvas.setTheme('dark');
}
