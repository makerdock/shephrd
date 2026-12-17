// Boot stage markers: `window.__stages` lists how far the renderer got ("123ms engine: canvaskit loaded"), so a hang says where it
// stops. `lastStage()` is named in the error ready() rejects with when the renderer does not start in time.
const t0 = typeof performance === 'undefined' ? 0 : performance.now();
export const stage = (name) => { (window.__stages ||= []).push(`${Math.round(performance.now() - t0)}ms ${name}`); };
export const lastStage = () => (window.__stages || []).slice(-1)[0] || 'none';
