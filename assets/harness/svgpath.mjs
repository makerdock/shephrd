// Minimal SVG path-data reader: `d` → absolute M / L / C / Z commands (arcs become cubics), and a flattener for the
// rasterizer. The official `d` strings are never rewritten on disk; this only reads them.

const ARGS = { M: 2, L: 2, H: 1, V: 1, C: 6, S: 4, Q: 4, T: 2, A: 7, Z: 0 };

function tokenize(d) {
  const out = [];
  const re = /([MmLlHhVvCcSsQqTtAaZz])|([-+]?(?:\d*\.\d+|\d+\.?)(?:[eE][-+]?\d+)?)/g;
  let m;
  while ((m = re.exec(d))) out.push(m[1] ?? Number(m[2]));
  return out;
}

/** Arc (endpoint form) → cubic Béziers, per the SVG implementation notes. */
function arcToCubics(x1, y1, rx, ry, phiDeg, fa, fs, x2, y2) {
  if (rx === 0 || ry === 0 || (x1 === x2 && y1 === y2)) return [['L', x2, y2]];
  rx = Math.abs(rx); ry = Math.abs(ry);
  const phi = (phiDeg * Math.PI) / 180, cp = Math.cos(phi), sp = Math.sin(phi);
  const dx = (x1 - x2) / 2, dy = (y1 - y2) / 2;
  const x1p = cp * dx + sp * dy, y1p = -sp * dx + cp * dy;
  const lam = (x1p * x1p) / (rx * rx) + (y1p * y1p) / (ry * ry);
  if (lam > 1) { rx *= Math.sqrt(lam); ry *= Math.sqrt(lam); }
  const num = rx * rx * ry * ry - rx * rx * y1p * y1p - ry * ry * x1p * x1p;
  const den = rx * rx * y1p * y1p + ry * ry * x1p * x1p;
  const co = (fa === fs ? -1 : 1) * Math.sqrt(Math.max(0, num / den));
  const cxp = (co * rx * y1p) / ry, cyp = (-co * ry * x1p) / rx;
  const cx = cp * cxp - sp * cyp + (x1 + x2) / 2, cy = sp * cxp + cp * cyp + (y1 + y2) / 2;
  const ang = (ux, uy, vx, vy) => Math.atan2(ux * vy - uy * vx, ux * vx + uy * vy);
  const th1 = ang(1, 0, (x1p - cxp) / rx, (y1p - cyp) / ry);
  let dth = ang((x1p - cxp) / rx, (y1p - cyp) / ry, (-x1p - cxp) / rx, (-y1p - cyp) / ry);
  if (!fs && dth > 0) dth -= 2 * Math.PI;
  if (fs && dth < 0) dth += 2 * Math.PI;
  const n = Math.max(1, Math.ceil(Math.abs(dth) / (Math.PI / 2) - 1e-9));
  const step = dth / n, t = (4 / 3) * Math.tan(step / 4);
  const out = [];
  let a = th1;
  const pt = (ang_) => [cx + rx * Math.cos(ang_) * cp - ry * Math.sin(ang_) * sp, cy + rx * Math.cos(ang_) * sp + ry * Math.sin(ang_) * cp];
  const dv = (ang_) => [-rx * Math.sin(ang_) * cp - ry * Math.cos(ang_) * sp, -rx * Math.sin(ang_) * sp + ry * Math.cos(ang_) * cp];
  for (let i = 0; i < n; i++) {
    const b = a + step;
    const p0 = pt(a), p1 = pt(b), d0 = dv(a), d1 = dv(b);
    out.push(['C', p0[0] + t * d0[0], p0[1] + t * d0[1], p1[0] - t * d1[0], p1[1] - t * d1[1], i === n - 1 ? x2 : p1[0], i === n - 1 ? y2 : p1[1]]);
    a = b;
  }
  return out;
}

/** → [['M',x,y], ['L',x,y], ['C',x1,y1,x2,y2,x,y], ['Z']] in absolute coordinates. */
export function parsePath(d) {
  const t = tokenize(d), out = [];
  let i = 0, cmd = null, x = 0, y = 0, sx = 0, sy = 0, lastC = null, lastQ = null;
  const num = () => { if (typeof t[i] !== 'number') throw new Error(`path: number expected at token ${i} in "${d.slice(0, 40)}"`); return t[i++]; };
  const flag = () => { const v = num(); if (v !== 0 && v !== 1) throw new Error('path: bad arc flag'); return v; };
  while (i < t.length) {
    if (typeof t[i] === 'string') cmd = t[i++];
    else if (cmd === 'M') cmd = 'L'; else if (cmd === 'm') cmd = 'l'; else if (cmd === 'Z' || cmd === 'z') throw new Error('path: number after Z');
    const rel = cmd === cmd.toLowerCase(), C = cmd.toUpperCase(), ox = rel ? x : 0, oy = rel ? y : 0;
    let c2 = null, q2 = null;
    if (C === 'M') { x = ox + num(); y = oy + num(); sx = x; sy = y; out.push(['M', x, y]); }
    else if (C === 'L') { x = ox + num(); y = oy + num(); out.push(['L', x, y]); }
    else if (C === 'H') { x = ox + num(); out.push(['L', x, y]); }
    else if (C === 'V') { y = oy + num(); out.push(['L', x, y]); }
    else if (C === 'C' || C === 'S') {
      let x1, y1;
      if (C === 'C') { x1 = ox + num(); y1 = oy + num(); } else if (lastC) { x1 = 2 * x - lastC[0]; y1 = 2 * y - lastC[1]; } else { x1 = x; y1 = y; }
      const x2 = ox + num(), y2 = oy + num(), ex = ox + num(), ey = oy + num();
      out.push(['C', x1, y1, x2, y2, ex, ey]); c2 = [x2, y2]; x = ex; y = ey;
    } else if (C === 'Q' || C === 'T') {
      let qx, qy;
      if (C === 'Q') { qx = ox + num(); qy = oy + num(); } else if (lastQ) { qx = 2 * x - lastQ[0]; qy = 2 * y - lastQ[1]; } else { qx = x; qy = y; }
      const ex = ox + num(), ey = oy + num();
      out.push(['C', x + (2 / 3) * (qx - x), y + (2 / 3) * (qy - y), ex + (2 / 3) * (qx - ex), ey + (2 / 3) * (qy - ey), ex, ey]);
      q2 = [qx, qy]; x = ex; y = ey;
    } else if (C === 'A') {
      const rx = num(), ry = num(), rot = num(), fa = flag(), fs = flag(), ex = ox + num(), ey = oy + num();
      out.push(...arcToCubics(x, y, rx, ry, rot, fa, fs, ex, ey)); x = ex; y = ey;
    } else if (C === 'Z') { out.push(['Z']); x = sx; y = sy; }
    else throw new Error(`path: unsupported command ${cmd}`);
    lastC = c2; lastQ = q2;
  }
  return out;
}

const r4 = (n) => Math.round(n * 10000) / 10000;

/** Transform absolute commands: x' = x·s + ox. */
export function transform(cmds, s, ox, oy) {
  return cmds.map(([c, ...v]) => [c, ...v.map((n, k) => r4(n * s + (k % 2 ? oy : ox)))]);
}

export const toD = (cmds) => cmds.map(([c, ...v]) => c + v.map(r4).join(' ')).join(' ');

/** Closed polygons (arrays of [x, y]) from commands, Béziers flattened. */
export function flatten(cmds, steps = 12) {
  const polys = [];
  let cur = null, x = 0, y = 0;
  for (const [c, ...v] of cmds) {
    if (c === 'M') { cur = [[v[0], v[1]]]; polys.push(cur); x = v[0]; y = v[1]; }
    else if (c === 'L') { cur.push([v[0], v[1]]); x = v[0]; y = v[1]; }
    else if (c === 'C') {
      for (let k = 1; k <= steps; k++) {
        const u = k / steps, w = 1 - u;
        cur.push([w * w * w * x + 3 * w * w * u * v[0] + 3 * w * u * u * v[2] + u * u * u * v[4], w * w * w * y + 3 * w * w * u * v[1] + 3 * w * u * u * v[3] + u * u * u * v[5]]);
      }
      x = v[4]; y = v[5];
    } else if (c === 'Z') { if (cur) { x = cur[0][0]; y = cur[0][1]; const first = cur; polys.push((cur = [[x, y]])); first.closed = true; } }
  }
  return polys.filter((p) => p.length > 1);
}

/** Non-zero winding number test of (px, py) against polygons (each implicitly closed). */
export function insideNonZero(polys, px, py) {
  let w = 0;
  for (const p of polys) {
    for (let a = 0, b = p.length - 1; a < p.length; b = a++) {
      const [x0, y0] = p[b], [x1, y1] = p[a];
      if (y0 <= py) { if (y1 > py && (x1 - x0) * (py - y0) - (px - x0) * (y1 - y0) > 0) w++; }
      else if (y1 <= py && (x1 - x0) * (py - y0) - (px - x0) * (y1 - y0) < 0) w--;
    }
  }
  return w !== 0;
}
