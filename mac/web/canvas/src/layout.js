// Auto-layout: a FRAME with props.layout = { mode: 'HORIZONTAL'|'VERTICAL', gap, padding (number or [t,r,b,l]),
// primary: 'START'|'CENTER'|'END'|'SPACE_BETWEEN', counter: 'START'|'CENTER'|'END'|'STRETCH', hugW, hugH } lays out its
// children (in list order) and writes the result into their x/y/w/h, so the stored scene is always the laid-out one and
// round-trips unchanged. A child with props.absolute is skipped; props.grow (a number) takes a share of the free space.

export function paddingOf(layout) {
  const p = layout.padding;
  if (Array.isArray(p)) return [p[0] || 0, p[1] || 0, p[2] || 0, p[3] || 0];
  const v = typeof p === 'number' ? p : 0;
  return [v, v, v, v];
}

export const isLayoutFrame = (n) => n.type === 'FRAME' && n.props && n.props.layout && (n.props.layout.mode === 'HORIZONTAL' || n.props.layout.mode === 'VERTICAL');

/** Returns a new node list with every auto-layout frame (deepest first, so hugging sizes propagate) laid out. */
export function relayout(list) {
  const byId = new Map(list.map((n, i) => [n.id, i]));
  const next = list.slice();
  const kids = new Map();
  for (const n of next) if (n.parentId !== null) {
    if (!kids.has(n.parentId)) kids.set(n.parentId, []);
    kids.get(n.parentId).push(n.id);
  }
  const visit = (id) => {
    for (const k of kids.get(id) || []) visit(k);
    const node = next[byId.get(id)];
    if (isLayoutFrame(node)) layoutOne(node, next, byId, kids.get(id) || []);
  };
  for (const n of list) if (n.parentId === null || !byId.has(n.parentId)) visit(n.id);
  return next;
}

function layoutOne(frame, next, byId, childIds) {
  const L = frame.props.layout;
  const horiz = L.mode === 'HORIZONTAL';
  const gap = typeof L.gap === 'number' ? L.gap : 0;
  const [pt, pr, pb, pl] = paddingOf(L);
  const kids = childIds.map((id) => next[byId.get(id)]).filter((k) => !(k.props && k.props.absolute));
  const n = kids.length;
  const sizeP = (k) => (horiz ? k.w : k.h), sizeC = (k) => (horiz ? k.h : k.w);
  const padP = horiz ? pl + pr : pt + pb, padC = horiz ? pt + pb : pl + pr;
  const hugP = horiz ? !!L.hugW : !!L.hugH, hugC = horiz ? !!L.hugH : !!L.hugW;
  const sums = kids.reduce((s, k) => s + sizeP(k), 0) + gap * Math.max(0, n - 1);
  const maxC = kids.reduce((m, k) => Math.max(m, sizeC(k)), 0);
  let frameP = horiz ? frame.w : frame.h, frameC = horiz ? frame.h : frame.w;
  if (hugP && n) frameP = sums + padP;
  if (hugC && n) frameC = maxC + padC;
  const innerP = Math.max(0, frameP - padP), innerC = Math.max(0, frameC - padC);
  const free = innerP - sums;
  const growSum = hugP ? 0 : kids.reduce((s, k) => s + (typeof k.props.grow === 'number' && k.props.grow > 0 ? k.props.grow : 0), 0);
  const sizes = kids.map((k) => {
    let p = sizeP(k), c = sizeC(k);
    if (growSum > 0 && typeof k.props.grow === 'number' && k.props.grow > 0 && free > 0) p += (free * k.props.grow) / growSum;
    if (L.counter === 'STRETCH') c = innerC;
    return [p, c];
  });
  const leftover = Math.max(0, innerP - sizes.reduce((s, [p]) => s + p, 0) - gap * Math.max(0, n - 1));
  let cursor = horiz ? pl : pt, step = gap;
  if (growSum === 0) {
    if (L.primary === 'CENTER') cursor += leftover / 2;
    else if (L.primary === 'END') cursor += leftover;
    else if (L.primary === 'SPACE_BETWEEN' && n > 1) step = gap + leftover / (n - 1);
  }
  const r = (v) => Math.round(v * 100) / 100;
  kids.forEach((k, i) => {
    const [p, c] = sizes[i];
    const offC = (horiz ? pt : pl) + (L.counter === 'CENTER' ? (innerC - c) / 2 : L.counter === 'END' ? innerC - c : 0);
    const x = horiz ? cursor : offC, y = horiz ? offC : cursor;
    const w = horiz ? p : c, h = horiz ? c : p;
    cursor += p + step;
    const nx = r(x), ny = r(y), nw = r(w), nh = r(h);
    if (k.x !== nx || k.y !== ny || k.w !== nw || k.h !== nh) next[byId.get(k.id)] = { ...k, x: nx, y: ny, w: nw, h: nh };
  });
  const fw = r(horiz ? frameP : frameC), fh = r(horiz ? frameC : frameP);
  if (frame.w !== fw || frame.h !== fh) next[byId.get(frame.id)] = { ...frame, w: fw, h: fh };
}
