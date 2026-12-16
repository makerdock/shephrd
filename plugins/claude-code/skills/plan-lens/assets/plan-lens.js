/* plan-lens runtime: lens diagrams, themed Mermaid, the Needs-you field, table labels. No dependencies
   except Mermaid 11.4.1 from jsDelivr, loaded only when the page has a pre.mermaid. */
{
  const $ = (s, r = document) => r.querySelector(s);
  const $$ = (s, r = document) => [...r.querySelectorAll(s)];
  const NS = 'http://www.w3.org/2000/svg';
  const el = (tag, attrs = {}, parent) => {
    const n = document.createElementNS(NS, tag);
    for (const k in attrs) n.setAttribute(k, attrs[k]);
    if (parent) parent.appendChild(n);
    return n;
  };
  const reduce = matchMedia('(prefers-reduced-motion: reduce)').matches;
  const PAGE = location.pathname + '#' + (document.title || 'plan');
  const store = {
    get(k) { try { return JSON.parse(localStorage.getItem(PAGE + k)); } catch (e) { return null; } },
    set(k, v) { try { localStorage.setItem(PAGE + k, JSON.stringify(v)); } catch (e) {} }
  };
  // Resolve a CSS colour token (light-dark() included) to rgb().
  const probe = document.createElement('span');
  probe.style.display = 'none';
  document.body.appendChild(probe);
  const tok = (name) => { probe.style.color = 'var(' + name + ')'; return getComputedStyle(probe).color; };

  /* ================= lens: architecture diagram ================= */

  function routePoints(a, b, side, g) {
    // a, b: node boxes {x,y,w,h,lane,row}. Returns polyline points.
    const ac = { x: a.x + a.w / 2, y: a.y + a.h / 2 }, bc = { x: b.x + b.w / 2, y: b.y + b.h / 2 };
    if (a.lane === b.lane) {
      const down = b.row > a.row;
      if (Math.abs(b.row - a.row) === 1 && side !== 'left' && side !== 'right') {
        return down ? [[ac.x, a.y + a.h], [bc.x, b.y]] : [[ac.x, a.y], [bc.x, b.y + b.h]];
      }
      const right = side !== 'left';
      const gx = right ? a.x + a.w + g.pad - 6 : a.x - g.pad + 6;
      const ax = right ? a.x + a.w : a.x, bx = right ? b.x + b.w : b.x;
      return [[ax, ac.y], [gx, ac.y], [gx, bc.y], [bx, bc.y]];
    }
    const toRight = b.lane > a.lane;
    const ax = toRight ? a.x + a.w : a.x, bx = toRight ? b.x : b.x + b.w;
    // A row is clear when no card sits on it in the lanes strictly between source and target.
    const lo = Math.min(a.lane, b.lane), hi = Math.max(a.lane, b.lane);
    const clear = (row) => { for (let l = lo + 1; l < hi; l++) if (g.occ[l + ':' + row]) return false; return true; };
    // gutters: gutter i runs between lane i and lane i+1
    const gutX = (gi, key) => {
      const slot = (g.slots[key + gi] = (g.slots[key + gi] || 0) + 1);
      return g.laneX(gi) + g.laneW + g.gap / 2 + ((slot % 2 ? 1 : -1) * Math.ceil((slot - 1) / 2)) * 9;
    };
    const gSrc = toRight ? a.lane : a.lane - 1, gDst = toRight ? b.lane - 1 : b.lane;
    if (a.row === b.row && clear(a.row)) return [[ax, ac.y], [bx, bc.y]];
    if (clear(a.row)) { const gx = gutX(gDst, 'g'); return [[ax, ac.y], [gx, ac.y], [gx, bc.y], [bx, bc.y]]; }
    if (clear(b.row)) { const gx = gutX(gSrc, 'g'); return [[ax, ac.y], [gx, ac.y], [gx, bc.y], [bx, bc.y]]; }
    // channel route: down the source gutter, along the empty band between rows, up the target gutter
    const band = b.row > a.row ? b.y - (g.rowH - b.h) / 2 : b.y + b.h + (g.rowH - b.h) / 2;
    const cs = (g.slots['c' + band] = (g.slots['c' + band] || 0) + 1);
    const cy = band + ((cs % 2 ? 1 : -1) * Math.ceil((cs - 1) / 2)) * 8;
    const gs = gutX(gSrc, 'g'), gd = gutX(gDst, 'g');
    return [[ax, ac.y], [gs, ac.y], [gs, cy], [gd, cy], [gd, bc.y], [bx, bc.y]];
  }
  function pathOf(pts, r = 9) {
    let d = 'M' + pts[0][0] + ',' + pts[0][1];
    for (let i = 1; i < pts.length; i++) {
      const [x, y] = pts[i];
      if (i < pts.length - 1) {
        const [px, py] = pts[i - 1], [nx, ny] = pts[i + 1];
        const l1 = Math.hypot(x - px, y - py), l2 = Math.hypot(nx - x, ny - y);
        const rr = Math.min(r, l1 / 2, l2 / 2);
        const sx = x - ((x - px) / (l1 || 1)) * rr, sy = y - ((y - py) / (l1 || 1)) * rr;
        const ex = x + ((nx - x) / (l2 || 1)) * rr, ey = y + ((ny - y) / (l2 || 1)) * rr;
        d += ' L' + sx.toFixed(1) + ',' + sy.toFixed(1) + ' Q' + x + ',' + y + ' ' + ex.toFixed(1) + ',' + ey.toFixed(1);
      } else d += ' L' + x + ',' + y;
    }
    return d;
  }
  function longestSeg(pts) {
    let best = 0, bi = 0;
    for (let i = 1; i < pts.length; i++) {
      const l = Math.hypot(pts[i][0] - pts[i - 1][0], pts[i][1] - pts[i - 1][1]);
      if (l > best) { best = l; bi = i; }
    }
    const [x1, y1] = pts[bi - 1], [x2, y2] = pts[bi];
    return { x: (x1 + x2) / 2, y: (y1 + y2) / 2, vertical: Math.abs(x1 - x2) < 1 };
  }

  function mountLens(root) {
    const data = JSON.parse($('script.lens-data', root).textContent);
    const stage = $('.stage', root), stepsEl = $('.steps', root), detail = $('.detail', root);
    const playBtn = $('[data-act=play]', root), allBtn = $('[data-act=all]', root), fitBtn = $('[data-act=fit]', root);
    let fitChoice = null; // null = automatic
    let current = -1, timer = null, selected = null, svg, view;
    const laneIx = Object.fromEntries(data.lanes.map((l, i) => [l.id, i]));
    const nodeById = Object.fromEntries(data.nodes.map((n) => [n.id, n]));
    const edgeKey = (e) => e.from + '>' + e.to;

    // steps list
    stepsEl.innerHTML = '';
    data.steps.forEach((s, i) => {
      const li = document.createElement('li');
      li.tabIndex = 0;
      const b = document.createElement('b'); b.textContent = s.title; li.appendChild(b);
      li.appendChild(document.createTextNode(s.body));
      li.addEventListener('click', () => { stop(); show(current === i ? -1 : i); });
      li.addEventListener('keydown', (ev) => { if (ev.key === 'Enter' || ev.key === ' ') { ev.preventDefault(); stop(); show(i); } });
      li.addEventListener('mouseenter', () => { if (!timer) light(i); });
      li.addEventListener('mouseleave', () => { if (!timer) light(current); });
      stepsEl.appendChild(li);
    });

    const badgeOf = (nd) => nd.badge || (nd.delta === 'changed' ? 'Changed' : nd.delta === 'removed' ? 'Removed' : '');
    const hit = (r, s, m = 3) => r.x < s.x + s.w + m && s.x < r.x + r.w + m && r.y < s.y + s.h + m && s.y < r.y + r.h + m;

    // Phone view: the same lanes as stacked lists; a step lights its cards. No edges to squint at.
    function drawList() {
      stage.classList.remove('fit');
      if (fitBtn) fitBtn.hidden = true;
      stage.innerHTML = '';
      const list = document.createElement('div'); list.className = 'lens-list'; stage.appendChild(list);
      data.lanes.forEach((l) => {
        const sec = document.createElement('section'); sec.className = 'lane';
        const h = document.createElement('h4'); h.textContent = l.label; sec.appendChild(h);
        if (l.sub) { const s = document.createElement('small'); s.textContent = l.sub; sec.appendChild(s); }
        data.nodes.filter((n) => n.lane === l.id).sort((p, q) => p.row - q.row).forEach((nd) => {
          const c = document.createElement('button');
          c.className = ['card2', 'node', nd.delta || 'existing', nd.gate ? 'gate' : ''].join(' ');
          c.dataset.id = nd.id;
          const b = document.createElement('b'); b.textContent = nd.title;
          const bl = badgeOf(nd);
          if (bl) { const tg = document.createElement('span'); tg.className = 'tag ' + (nd.gate ? '' : nd.delta || ''); tg.textContent = bl; b.appendChild(tg); }
          c.appendChild(b);
          if (nd.sub) { const s = document.createElement('code'); s.textContent = nd.sub; c.appendChild(s); }
          data.edges.filter((e) => e.from === nd.id).forEach((e) => {
            const to = document.createElement('span'); to.className = 'to';
            to.textContent = '→ ' + nodeById[e.to].title + (e.label ? ' · ' + e.label.replace(/\n/g, ' ') : '');
            c.appendChild(to);
          });
          c.addEventListener('click', () => select(nd.id));
          sec.appendChild(c);
        });
        list.appendChild(sec);
      });
      view = list;
      light(current);
      if (selected) markSel();
    }

    function draw() {
      const avail = stage.clientWidth || 900;
      if (avail < 640) return drawList();
      const n = data.lanes.length, rows = Math.max(...data.nodes.map((x) => x.row)) + 1;
      const gap = 60, pad = 10, outer = 12, top = 58, rowH = data.rowHeight || 104, nodeH = 60;
      const laneW = Math.max(data.minLaneWidth || 180, Math.floor((avail - outer * 2 - gap * (n - 1)) / n));
      const W = outer * 2 + n * laneW + (n - 1) * gap, H = top + rows * rowH + 8;
      const g = { gap, pad, laneW, rowH, slots: {}, occ: {}, laneX: (i) => outer + i * (laneW + gap) };
      data.nodes.forEach((nd) => { g.occ[laneIx[nd.lane] + ':' + nd.row] = true; });
      stage.innerHTML = '';
      svg = el('svg', { viewBox: `0 0 ${W} ${H}`, width: W, height: H, role: 'img', 'aria-label': data.title || 'Architecture' }, stage);
      view = svg;
      el('title', {}, svg).textContent = data.title || 'Architecture';
      const lanesG = el('g', {}, svg), zonesG = el('g', {}, svg), edgesG = el('g', {}, svg), labelsG = el('g', {}, svg), nodesG = el('g', {}, svg), pulseG = el('g', {}, svg);
      const box = {};
      data.nodes.forEach((nd) => {
        const li = laneIx[nd.lane];
        box[nd.id] = { x: g.laneX(li) + pad, y: top + nd.row * rowH + 12, w: laneW - pad * 2, h: nodeH, lane: li, row: nd.row };
      });
      data.lanes.forEach((l, i) => {
        const x = g.laneX(i);
        // a lane ends under its last card, so a two-card lane is not a tall empty column
        const last = Math.max(...data.nodes.filter((nd) => nd.lane === l.id).map((nd) => nd.row));
        const h = top + last * rowH + 12 + nodeH + 16 - 10;
        el('rect', { class: 'lane-box', x, y: 10, width: laneW, height: h, rx: 14 }, lanesG);
        const t = el('text', { class: 'lane-label', x: x + 14, y: 31 }, lanesG); t.textContent = l.label;
        if (l.sub) { const s = el('text', { class: 'lane-sub', x: x + 14, y: 47 }, lanesG); s.textContent = l.sub; }
      });
      (data.zones || []).forEach((z) => {
        const bs = z.nodes.map((id) => box[id]);
        const x1 = Math.min(...bs.map((b) => b.x)) - 9, y1 = Math.min(...bs.map((b) => b.y)) - 22;
        const x2 = Math.max(...bs.map((b) => b.x + b.w)) + 9, y2 = Math.max(...bs.map((b) => b.y + b.h)) + 9;
        const zg = el('g', { class: 'zone' }, zonesG);
        el('rect', { x: x1, y: y1, width: x2 - x1, height: y2 - y1, rx: 12 }, zg);
        const t = el('text', { x: x1 + 10, y: y1 + 14 }, zg); t.textContent = z.label;
      });
      // labels avoid every card and every label already placed
      const taken = Object.values(box).map((b) => ({ x: b.x, y: b.y - 8, w: b.w, h: b.h + 8 }));
      const placeLabel = (pts, lw, lh, e) => {
        const segs = [];
        for (let i = 1; i < pts.length; i++) {
          const [x1, y1] = pts[i - 1], [x2, y2] = pts[i];
          segs.push({ x1, y1, x2, y2, len: Math.hypot(x2 - x1, y2 - y1), v: Math.abs(x1 - x2) < 1 });
        }
        segs.sort((p, q) => q.len - p.len);
        for (const s of segs) {
          if (s.len < (s.v ? lh : lw) + 8) continue;
          for (const f of [0.5, 0.35, 0.65, 0.22, 0.78]) {
            const mx = s.x1 + (s.x2 - s.x1) * f, my = s.y1 + (s.y2 - s.y1) * f;
            const cands = s.v ? [[mx + 6, my - lh / 2], [mx - lw - 6, my - lh / 2]] : [[mx - lw / 2, my - lh - 3], [mx - lw / 2, my + 3]];
            for (const [x, y] of cands) {
              const r = { x, y, w: lw, h: lh };
              if (x < 2 || x + lw > W - 2 || y < 2 || y + lh > H - 2) continue;
              if (!taken.some((o) => hit(r, o))) return r;
            }
          }
        }
        // nothing is clear: take the spot along any segment that covers the least
        const area = (r) => taken.reduce((a, o) => a + Math.max(0, Math.min(r.x + r.w, o.x + o.w) - Math.max(r.x, o.x)) * Math.max(0, Math.min(r.y + r.h, o.y + o.h) - Math.max(r.y, o.y)), 0);
        let best = null, bestA = Infinity;
        for (const s of segs) for (const f of [0.5, 0.25, 0.75, 0, 1]) {
          const mx = s.x1 + (s.x2 - s.x1) * f, my = s.y1 + (s.y2 - s.y1) * f;
          for (const [x, y] of [[mx - lw / 2, my - lh - 3], [mx - lw / 2, my + 3], [mx + 6, my - lh / 2], [mx - lw - 6, my - lh / 2]]) {
            const r = { x: Math.min(Math.max(2, x), W - lw - 2), y: Math.min(Math.max(2, y), H - lh - 2), w: lw, h: lh };
            const a = area(r);
            if (a < bestA) { bestA = a; best = r; }
          }
        }
        return best;
      };
      data.edges.forEach((e, ei) => {
        const a = box[e.from], b = box[e.to];
        if (!a || !b) { console.warn('lens: unknown node in edge', e); return; }
        const pts = routePoints(a, b, e.side, g);
        const cls = ['edge', e.kind || 'normal', e.delta || ''].join(' ').trim();
        const p = el('path', { class: cls, d: pathOf(pts), 'data-k': edgeKey(e), 'marker-end': `url(#${root.id}-mk-${e.kind === 'hero' ? 'hero' : 'n'})` }, edgesG);
        p.id = root.id + '-e' + ei;
        if (e.label) {
          const lines = e.label.split('\n');
          const lg = el('g', { class: 'elabel ' + (e.kind || ''), 'data-k': edgeKey(e) }, labelsG);
          const bg = el('rect', { rx: 4 }, lg);
          const ts = lines.map((s) => { const t = el('text', {}, lg); t.textContent = s; return t; });
          const lw = Math.max(...ts.map((t) => t.getComputedTextLength())) + 10, lh = lines.length * 14 + 4;
          const r = placeLabel(pts, lw, lh, e);
          r.x += e.dx || 0; r.y += e.dy || 0;
          taken.push(r);
          bg.setAttribute('x', r.x); bg.setAttribute('y', r.y); bg.setAttribute('width', lw); bg.setAttribute('height', lh);
          ts.forEach((t, li) => { t.setAttribute('x', r.x + 5); t.setAttribute('y', r.y + 14 + li * 14); });
        }
      });
      // markers
      const defs = el('defs', {}, svg);
      [['hero', 'var(--accent)'], ['n', 'var(--dim)']].forEach(([id, c]) => {
        const mk = el('marker', { id: `${root.id}-mk-${id}`, viewBox: '0 0 10 10', refX: 9, refY: 5, markerWidth: 6.5, markerHeight: 6.5, orient: 'auto-start-reverse' }, defs);
        el('path', { d: 'M1,1 L9,5 L1,9', fill: 'none', style: `stroke:${c}`, 'stroke-width': 1.7, 'stroke-linecap': 'round', 'stroke-linejoin': 'round' }, mk);
      });
      data.nodes.forEach((nd) => {
        const b = box[nd.id];
        const ng = el('g', { class: ['node', nd.delta || 'existing', nd.gate ? 'gate' : ''].join(' '), 'data-id': nd.id, tabindex: 0, role: 'button', 'aria-label': nd.title }, nodesG);
        el('rect', { class: 'box', x: b.x, y: b.y, width: b.w, height: b.h, rx: 10 }, ng);
        const t = el('text', { class: 't', x: b.x + 12, y: b.y + 26 }, ng); t.textContent = nd.title;
        if (nd.sub) { const s = el('text', { class: 's', x: b.x + 12, y: b.y + 45 }, ng); s.textContent = nd.sub; }
        // a line never runs past its card: trim with an ellipsis; the full text is in the tooltip and the detail panel
        $$('text', ng).forEach((x) => {
          const full = x.textContent, max = b.w - 18;
          if (x.getComputedTextLength() <= max) return;
          let n = full.length;
          while (n > 4 && x.getComputedTextLength() > max) x.textContent = full.slice(0, --n).trimEnd() + '…';
        });
        el('title', {}, ng).textContent = nd.title + (nd.sub ? ' — ' + nd.sub : '');
        const label = badgeOf(nd);
        if (label) {
          const bg = el('g', { class: 'badge' }, ng);
          const br = el('rect', { y: b.y - 9, height: 18, rx: 9 }, bg);
          const bt = el('text', { y: b.y + 4 }, bg); bt.textContent = label;
          const bw = bt.getComputedTextLength() + 14;
          br.setAttribute('x', b.x + b.w - bw - 8); br.setAttribute('width', bw);
          bt.setAttribute('x', b.x + b.w - bw - 1);
        }
        ng.addEventListener('click', () => select(nd.id));
        ng.addEventListener('keydown', (ev) => { if (ev.key === 'Enter' || ev.key === ' ') { ev.preventDefault(); select(nd.id); } });
      });
      svg.pulseG = pulseG;
      // Fit only while text stays readable (scale >= 0.92 keeps 11.5px design text at 11px or more); otherwise scroll at 1:1.
      const auto = W <= avail || avail / W >= 0.92;
      const fit = fitChoice === null ? auto : fitChoice;
      stage.classList.toggle('fit', fit);
      if (fitBtn) { fitBtn.textContent = fit ? 'Actual size' : 'Fit'; fitBtn.hidden = W <= avail; }
      light(current);
      if (selected) markSel();
    }

    function pulses(keys) {
      if (view !== svg || !svg) return;
      const pg = svg.pulseG; pg.innerHTML = '';
      if (reduce) return;
      const paths = $$('path.edge', svg).filter((p) => keys ? keys.includes(p.dataset.k) : p.classList.contains('hero'));
      paths.forEach((p, i) => {
        const len = p.getTotalLength();
        const c = el('circle', { class: 'pulse', r: 3.6 }, pg);
        const am = el('animateMotion', { dur: Math.max(1.4, len / 140).toFixed(2) + 's', repeatCount: 'indefinite', begin: (i * 0.35).toFixed(2) + 's' }, c);
        el('mpath', { href: '#' + p.id }, am);
      });
    }
    function light(i) {
      if (!view) return;
      $$('.lit', view).forEach((x) => x.classList.remove('lit'));
      if (i < 0) { view.classList.remove('focus'); pulses(null); return; }
      const s = data.steps[i];
      const keys = (s.edges || []).map((k) => k.replace(/\s/g, ''));
      // a step lights its nodes, the edges it names, and edges between its nodes
      const ns = new Set(s.nodes || []);
      data.edges.forEach((e) => { if (ns.has(e.from) && ns.has(e.to) && !keys.includes(edgeKey(e))) keys.push(edgeKey(e)); });
      keys.forEach((k) => { const [f, t] = k.split('>'); ns.add(f); ns.add(t); });
      ns.forEach((id) => { const n = $(`.node[data-id="${id}"]`, view); if (n) n.classList.add('lit'); });
      keys.forEach((k) => $$(`[data-k="${k}"]`, view).forEach((x) => x.classList.add('lit')));
      view.classList.add('focus');
      pulses(keys);
    }
    function show(i) {
      current = i;
      $$('li', stepsEl).forEach((li, j) => li.classList.toggle('on', j === i));
      light(i);
      if (i >= 0) {
        const li = stepsEl.children[i];
        if (li && stepsEl.scrollHeight > stepsEl.clientHeight) stepsEl.scrollTo({ top: li.offsetTop - 8, behavior: reduce ? 'auto' : 'smooth' });
        const first = view === svg && $(`.node[data-id="${(data.steps[i].nodes || [])[0]}"]`, svg);
        if (first && stage.scrollWidth > stage.clientWidth) {
          const bb = first.getBBox();
          stage.scrollTo({ left: bb.x - 40, behavior: reduce ? 'auto' : 'smooth' });
        }
      }
    }
    function stop() { if (timer) { clearInterval(timer); timer = null; } if (playBtn) playBtn.textContent = '▶ Walk through'; }
    function select(id) {
      selected = selected === id ? null : id;
      markSel();
      if (!detail) return;
      if (!selected) { detail.classList.remove('open'); return; }
      const nd = nodeById[id];
      detail.innerHTML = '';
      const h = document.createElement('h3'); h.textContent = nd.title; detail.appendChild(h);
      const tag = document.createElement('span'); tag.className = 'tag ' + (nd.delta || ''); tag.textContent = badgeOf(nd) || { new: 'New', existing: 'Exists', later: 'Later' }[nd.delta || 'existing']; detail.appendChild(tag);
      if (nd.sub) { const c = document.createElement('code'); c.textContent = nd.sub; detail.appendChild(c); }
      if (nd.detail) { const p = document.createElement('p'); p.textContent = nd.detail; detail.appendChild(p); }
      const ins = data.edges.filter((e) => e.to === id), outs = data.edges.filter((e) => e.from === id);
      const ul = document.createElement('ul');
      ins.forEach((e) => { const li = document.createElement('li'); li.textContent = '← ' + nodeById[e.from].title + (e.label ? ': ' + e.label.replace(/\n/g, ' ') : ''); ul.appendChild(li); });
      outs.forEach((e) => { const li = document.createElement('li'); li.textContent = '→ ' + nodeById[e.to].title + (e.label ? ': ' + e.label.replace(/\n/g, ' ') : ''); ul.appendChild(li); });
      (nd.files || []).forEach((f) => { const li = document.createElement('li'); const c = document.createElement('code'); c.textContent = f; li.appendChild(c); ul.appendChild(li); });
      if (ul.children.length) detail.appendChild(ul);
      detail.classList.add('open');
    }
    function markSel() { if (view) $$('.node', view).forEach((n) => n.classList.toggle('sel', n.dataset.id === selected)); }

    if (playBtn) playBtn.addEventListener('click', () => {
      if (timer) { stop(); return; }
      playBtn.textContent = '❚❚ Pause';
      show((current + 1) % data.steps.length);
      timer = setInterval(() => show((current + 1) % data.steps.length), 3400);
    });
    if (allBtn) allBtn.addEventListener('click', () => { stop(); show(-1); });
    if (fitBtn) fitBtn.addEventListener('click', () => { fitChoice = !stage.classList.contains('fit'); draw(); });
    root.addEventListener('keydown', (ev) => {
      if (ev.target.closest('input,textarea')) return;
      if (ev.key === 'ArrowRight') { stop(); show(Math.min(current + 1, data.steps.length - 1)); }
      if (ev.key === 'ArrowLeft') { stop(); show(Math.max(current - 1, -1)); }
    });
    let lastW = 0;
    const ro = new ResizeObserver(() => { const w = stage.clientWidth; if (Math.abs(w - lastW) > 8) { lastW = w; draw(); } });
    ro.observe(stage);
    draw();
  }
  $$('.lens').forEach((r, i) => { if (!r.id) r.id = 'lens' + i; try { mountLens(r); } catch (e) { console.error('lens', e); } });

  /* ================= themed Mermaid ================= */
  const mm = $$('pre.mermaid');
  if (mm.length) {
    mm.forEach((p) => { p.dataset.src = p.textContent; });
    const themeVars = () => ({
      fontFamily: getComputedStyle(document.body).fontFamily, fontSize: '13px',
      background: tok('--page'), primaryColor: tok('--sheet'), primaryBorderColor: tok('--dim'), primaryTextColor: tok('--strong'),
      secondaryColor: tok('--canvas'), secondaryBorderColor: tok('--line'), secondaryTextColor: tok('--strong'),
      tertiaryColor: tok('--canvas'), tertiaryBorderColor: tok('--line'), tertiaryTextColor: tok('--strong'),
      lineColor: tok('--text'), textColor: tok('--strong'), mainBkg: tok('--sheet'), nodeBorder: tok('--dim'),
      clusterBkg: tok('--canvas'), clusterBorder: tok('--line'), titleColor: tok('--strong'), edgeLabelBackground: tok('--page'),
      actorBkg: tok('--sheet'), actorBorder: tok('--dim'), actorTextColor: tok('--strong'), actorLineColor: tok('--dim'),
      signalColor: tok('--text'), signalTextColor: tok('--strong'), labelBoxBkgColor: tok('--canvas'), labelBoxBorderColor: tok('--line'),
      labelTextColor: tok('--strong'), loopTextColor: tok('--text'), noteBkgColor: tok('--canvas'), noteBorderColor: tok('--accent'),
      noteTextColor: tok('--strong'), activationBkgColor: tok('--raised'), activationBorderColor: tok('--dim'), sequenceNumberColor: tok('--on-ink'),
      attributeBackgroundColorOdd: tok('--page'), attributeBackgroundColorEven: tok('--canvas'),
      cScale0: tok('--sheet'), cScale1: tok('--canvas'), cScale2: tok('--raised'), cScaleLabel0: tok('--strong'), cScaleLabel1: tok('--strong'), cScaleLabel2: tok('--strong'),
      git0: tok('--accent'), pie1: tok('--ink'), pie2: tok('--accent'), pie3: tok('--dim')
    });
    const classDefs = () => {
      // classDef values can't hold commas, so pass hex
      const c = (n) => {
        const m = tok(n).match(/\d+(\.\d+)?/g) || ['0', '0', '0'];
        return '#' + m.slice(0, 3).map((x) => Math.round(+x).toString(16).padStart(2, '0')).join('');
      };
      return `\nclassDef new fill:${c('--sheet')},stroke:${c('--new')},stroke-width:2px,color:${c('--strong')}` +
        `\nclassDef changed fill:${c('--sheet')},stroke:${c('--changed')},stroke-width:2px,color:${c('--strong')}` +
        `\nclassDef removed fill:${c('--sheet')},stroke:${c('--removed')},stroke-width:2px,stroke-dasharray:5 4,color:${c('--strong')}` +
        `\nclassDef later fill:transparent,stroke:${c('--dim')},stroke-dasharray:5 4,color:${c('--text')}` +
        `\nclassDef pick fill:${c('--sheet')},stroke:${c('--accent')},stroke-width:2.5px,color:${c('--strong')}` +
        `\nclassDef stop fill:${c('--ink')},stroke:${c('--ink')},color:${c('--on-ink')}`;
    };
    let busy = false;
    const render = async () => {
      if (!window.mermaid || busy) return;
      busy = true;
      try {
        window.mermaid.initialize({ startOnLoad: false, theme: 'base', themeVariables: themeVars(), securityLevel: 'strict',
          flowchart: { curve: 'basis', padding: 12, htmlLabels: true }, sequence: { mirrorActors: false, showSequenceNumbers: true }, er: { layoutDirection: 'LR' } });
        for (const p of mm) {
          let src = p.dataset.src;
          if (/^\s*(flowchart|graph|stateDiagram)/.test(src)) src += classDefs();
          p.removeAttribute('data-processed'); p.removeAttribute('data-done');
          p.textContent = src;
        }
        await window.mermaid.run({ nodes: mm });
        mm.forEach((p) => p.setAttribute('data-done', ''));
      } catch (e) { console.error('mermaid', e); }
      busy = false;
    };
    const s = document.createElement('script');
    s.src = 'https://cdn.jsdelivr.net/npm/mermaid@11.4.1/dist/mermaid.min.js';
    s.onload = render;
    s.onerror = () => mm.forEach((p) => { p.insertAdjacentHTML('beforebegin', '<p class="note">Chart library did not load; source shown.</p>'); });
    document.body.appendChild(s);
    new MutationObserver(render).observe(document.documentElement, { attributes: true, attributeFilter: ['data-theme'] });
    matchMedia('(prefers-color-scheme: dark)').addEventListener('change', render);
  }

  /* ================= Needs you: the aqua field ================= */
  const needs = $('.needs');
  if (needs) {
    const asks = $$('.ask', needs);
    const saved = store.get('answers') || {};
    const count = () => {
      const open = asks.filter((a) => !a.classList.contains('done')).length;
      $$('[data-open-count]').forEach((x) => { x.textContent = open; });
    };
    asks.forEach((a) => {
      const id = a.dataset.id;
      $$('.opts button', a).forEach((b) => {
        b.setAttribute('aria-pressed', saved[id] === b.textContent ? 'true' : 'false');
        b.addEventListener('click', () => {
          const on = b.getAttribute('aria-pressed') !== 'true';
          $$('.opts button', a).forEach((x) => x.setAttribute('aria-pressed', 'false'));
          b.setAttribute('aria-pressed', on ? 'true' : 'false');
          if (on) saved[id] = b.textContent; else delete saved[id];
          a.classList.toggle('done', on);
          store.set('answers', saved); count();
        });
      });
      const inp = $('input[type=text],textarea', a);
      if (inp) {
        if (saved[id]) inp.value = saved[id];
        inp.addEventListener('input', () => {
          const v = inp.value.trim();
          if (v) saved[id] = v; else delete saved[id];
          a.classList.toggle('done', !!v);
          store.set('answers', saved); count();
        });
      }
      a.classList.toggle('done', !!saved[id]);
    });
    count();
    /* ---- Copy answers (standalone) / decide through the app's bridge (embedded) ----
       Embedded = the host registered `webkit.messageHandlers.shephrd` (Mac or iPhone viewer). The page posts only
       `shephrd:ready` and `shephrd:decision` (docs/API.md "Artifact bridge") and gets `window.shephrdHost(ctx|result)`
       back. No plan id is sent: the host knows which artifact it loaded. Without a host, or when none answers in 1.5 s,
       the same cards show a Copy answers button and nothing else changes. */
    const copy = $('.copy', needs);
    const foot = $('.foot', needs);
    const bridge = window.webkit && window.webkit.messageHandlers && window.webkit.messageHandlers.shephrd;
    let ctx = null;
    const label = (a) => ($('.n', a) ? $('.n', a).textContent.trim() : a.dataset.id).slice(0, 40);
    const answers = () => asks.map((a) => ({ id: label(a), question: $('b', a).textContent.trim().slice(0, 2000), answer: String(saved[a.dataset.id] || '').slice(0, 2000) }));
    const answerText = () => {
      const title = (ctx && ctx.title) || document.title;
      const head = ctx && ctx.planId ? `Plan ${ctx.planId} · ${title}` : `Plan: ${title}`;
      return [head, ...answers().map((x) => `${x.id}. ${x.question} → ${x.answer || 'open'}`)].join('\n');
    };
    const copyText = async (text) => {
      try { await navigator.clipboard.writeText(text); return true; } catch (e) { /* not a secure context: fall through */ }
      const t = document.createElement('textarea');
      t.value = text; t.setAttribute('readonly', ''); t.style.cssText = 'position:fixed;top:0;left:0;opacity:0';
      document.body.appendChild(t); t.select();
      let ok = false;
      try { ok = document.execCommand('copy'); } catch (e) { ok = false; }
      t.remove();
      return ok;
    };
    if (copy) copy.addEventListener('click', async () => {
      const text = answerText();
      let box = $('.copybox', needs);
      if (box) box.remove();
      if (await copyText(text)) copy.textContent = 'Copied';
      else {
        copy.textContent = 'Copy failed: select the text';
        box = document.createElement('textarea');
        box.className = 'copybox'; box.readOnly = true; box.value = text; box.rows = Math.min(14, text.split('\n').length + 1);
        box.setAttribute('aria-label', 'Answers to copy');
        foot.after(box); box.select();
      }
      setTimeout(() => { copy.textContent = 'Copy answers'; }, 2200);
    });

    if (bridge && foot) {
      const say = (msg) => { try { bridge.postMessage(msg); } catch (e) { /* host gone */ } };
      const form = document.createElement('div');
      form.className = 'decide';
      form.hidden = true;
      form.innerHTML = '<textarea class="note" rows="3" maxlength="4000" placeholder="What should change?" aria-label="What should change?" hidden></textarea>' +
        '<div class="row"><span class="state" role="status" aria-live="polite"></span>' +
        '<button type="button" class="btn changes">Request changes</button><button type="button" class="btn go">Approve</button></div>';
      foot.after(form);
      const note = $('.note', form), state = $('.state', form), go = $('.go', form), changes = $('.changes', form);
      const lock = (on) => { go.disabled = changes.disabled = on; };
      const show = (c) => {
        ctx = c;
        form.hidden = false;
        if (copy) copy.hidden = true;
        const help = $('.nh p', needs);
        if (help) help.textContent = 'The plan waits on these. Answer the cards, then approve or ask for changes in one tap.';
        const span = $('span', foot);
        if (!c.decidable) {
          lock(true);
          state.textContent = c.status === 'draft' ? 'Not open for a decision until the plan is delivered again.' : `Plan ${c.status}.`;
        } else if (span) span.textContent = 'Answer the cards, then approve or ask for changes. Your answers go with it.';
      };
      window.shephrdHost = (m) => {
        if (!m || typeof m !== 'object') return;
        if (m.type === 'shephrd:context' && m.v === 1 && typeof m.nonce === 'string') show(m);
        else if (m.type === 'shephrd:result') {
          if (m.ok) {
            state.textContent = m.status === 'approved' ? 'Approved. The plan is being built.' : 'Sent. The Session will revise the plan.';
            lock(true);
          } else { state.textContent = String(m.error || 'Could not send. Try again.').slice(0, 200); lock(false); }
        }
      };
      const send = (choice) => {
        if (!ctx) return;
        // The host drops a message over its limits without a reply (build.py refuses such a page too).
        // Only answered cards go: open ones would fill the note's 4,000 characters by themselves.
        const answered = answers().filter((x) => x.answer);
        if (answered.length > 40) { state.textContent = 'Too many answers to send (40 at most). Answer in chat.'; return; }
        const body = { type: 'shephrd:decision', v: 1, nonce: ctx.nonce, choice, answers: answered };
        const n = note.value.trim();
        if (n) body.note = n.slice(0, 4000);
        state.textContent = 'Confirm in Shephrd…';
        lock(true);
        say(body);
      };
      go.addEventListener('click', () => send('approve'));
      changes.addEventListener('click', () => {
        if (note.hidden) { note.hidden = false; note.focus(); state.textContent = 'Say what to change, then tap again.'; return; }
        if (!note.value.trim() && !asks.some((a) => saved[a.dataset.id])) { note.focus(); state.textContent = 'Say what to change first.'; return; }
        send('request-changes');
      });
      say({ type: 'shephrd:ready', v: 1 });
      // No answer from the host: behave as standalone (Copy answers stays).
    }
  }

  /* ================= checklists remember ================= */
  const checks = $$('.checks input[type=checkbox]');
  if (checks.length) {
    const st = store.get('checks') || {};
    checks.forEach((c, i) => { c.checked = !!st[i]; c.addEventListener('change', () => { st[i] = c.checked; store.set('checks', st); }); });
  }

  /* ================= stacked table labels on phones ================= */
  $$('table.stack').forEach((t) => {
    const heads = [...t.rows[0].cells].map((c) => c.textContent);
    [...t.rows].slice(1).forEach((r) => [...r.cells].forEach((c, i) => { c.dataset.l = heads[i] || ''; }));
  });
}
