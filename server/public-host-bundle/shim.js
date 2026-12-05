// A sandboxed artifact page has an opaque origin: touching localStorage throws. Agentation (and the artifact's own
// scripts) get an in-memory one instead, so nothing breaks and nothing persists or reaches the viewer's real storage.
try {
  window.localStorage.getItem('x');
} catch {
  const mem = new Map();
  const store = {
    getItem: (k) => (mem.has(String(k)) ? mem.get(String(k)) : null),
    setItem: (k, v) => void mem.set(String(k), String(v)),
    removeItem: (k) => void mem.delete(String(k)),
    clear: () => mem.clear(),
    key: (i) => [...mem.keys()][i] ?? null,
    get length() { return mem.size; },
  };
  for (const name of ['localStorage', 'sessionStorage']) {
    try { Object.defineProperty(window, name, { value: store, configurable: true }); } catch {}
  }
}
