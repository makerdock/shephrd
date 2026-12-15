// The Mac PR viewer's "Files changed" page (Views/PullRequests/PRDiffWebView.swift loads it in a WKWebView, offline).
//
// Swift → page: `window.prDiff.render(payload)`, `.update({threads, pending})`, `.setTheme('light'|'dark')`,
// `.setDiffStyle('split'|'unified')`, `.draftDone(key, error?)`, `.replyDone(threadId, error?)`, `.resolveDone(threadId, error?)`.
// Page → Swift: `webkit.messageHandlers.prDiff.postMessage({type, ...})` with type `ready`, `comment`, `reply`, `resolve`,
// `removePending`, `open`, `diffStyle`, `error`.
//
// Each file is a FileDiff from @pierre/diffs, drawn only when it nears the viewport (IntersectionObserver), so a big
// PR stays responsive; a file over LARGE_LINES changed lines starts collapsed. Review threads, pending review comments
// and open comment boxes are pierre line annotations on their lines; outdated threads are listed above the file's diff.
import { FileDiff, processFile, parsePatchFiles, getFiletypeFromFileName, setLanguageOverride } from '@pierre/diffs';
import { bundledLanguages } from 'shiki/langs';

const LARGE_LINES = 1500;

const state = {
  files: [], // {path, previousPath, status, additions, deletions, patch, binary, tooLarge, url, fileDiff?}
  threads: [],
  pending: [],
  diffStyle: 'split',
  theme: 'light',
  prUrl: '',
  rendered: new Map(), // path -> {inst, body}
  collapsed: new Set(),
  drafts: new Map(), // key -> {path, side, line, startLine, startSide, text, sending, error}
  replies: new Map(), // threadId -> {text, sending, error}
  openResolved: new Set(),
  busyResolve: new Set(),
};

function post(type, payload = {}) {
  try {
    window.webkit?.messageHandlers?.prDiff?.postMessage({ type, ...payload });
  } catch (e) {
    console.error(e);
  }
}

window.addEventListener('error', (e) => post('error', { message: String(e.message || e) }));

// MARK: - Small helpers

function el(tag, cls, text) {
  const n = document.createElement(tag);
  if (cls) n.className = cls;
  if (text != null) n.textContent = text;
  return n;
}

function esc(s) {
  return String(s).replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c]);
}

/** A small, safe Markdown subset for comment bodies: fenced code, inline code, bold, italics, links, paragraphs. */
function markdown(src) {
  const parts = String(src || '').replace(/<!--[\s\S]*?-->/g, '').split(/```/);
  let html = '';
  parts.forEach((part, i) => {
    if (i % 2 === 1) {
      const nl = part.indexOf('\n');
      const lang = nl >= 0 ? part.slice(0, nl).trim() : '';
      const code = nl >= 0 ? part.slice(nl + 1) : part;
      html += `<pre class="md-code${lang === 'suggestion' ? ' suggestion' : ''}">${lang === 'suggestion' ? '<div class="md-code-label">Suggested change</div>' : ''}<code>${esc(code.replace(/\n$/, ''))}</code></pre>`;
      return;
    }
    for (const para of part.split(/\n{2,}/)) {
      const t = para.trim();
      if (!t) continue;
      let h = esc(t);
      h = h.replace(/`([^`\n]+)`/g, '<code>$1</code>');
      h = h.replace(/\*\*([^*\n]+)\*\*/g, '<strong>$1</strong>');
      h = h.replace(/(^|[\s(])\*([^*\n]+)\*/g, '$1<em>$2</em>');
      h = h.replace(/\[([^\]\n]+)\]\((https?:\/\/[^)\s]+)\)/g, '<a href="$2" data-ext="1">$1</a>');
      h = h.replace(/(^|[\s(])(https?:\/\/[^\s<)]+)/g, '$1<a href="$2" data-ext="1">$2</a>');
      h = h.replace(/\n/g, '<br>');
      html += `<p>${h}</p>`;
    }
  });
  return html;
}

function ago(ms) {
  if (!ms) return '';
  const s = Math.max(0, (Date.now() - ms) / 1000);
  if (s < 60) return 'just now';
  if (s < 3600) return `${Math.floor(s / 60)}m ago`;
  if (s < 86400) return `${Math.floor(s / 3600)}h ago`;
  if (s < 86400 * 30) return `${Math.floor(s / 86400)}d ago`;
  return new Date(ms).toLocaleDateString(undefined, { month: 'short', day: 'numeric', year: 'numeric' });
}

function avatar(login) {
  const a = el('span', 'avatar', (login || '?').slice(0, 1).toUpperCase());
  let h = 0;
  for (const c of login || '?') h = (h * 31 + c.charCodeAt(0)) % 360;
  a.style.setProperty('--hue', String(h));
  return a;
}

function button(label, cls, onClick) {
  const b = el('button', cls, label);
  b.type = 'button';
  b.addEventListener('click', (e) => {
    e.preventDefault();
    e.stopPropagation();
    onClick(e);
  });
  return b;
}

/** Keeps pierre's own pointer handling (line selection) away from the boxes we put on its lines. */
function isolate(node) {
  for (const t of ['pointerdown', 'pointermove', 'click', 'mousedown']) node.addEventListener(t, (e) => e.stopPropagation());
  return node;
}

document.addEventListener('click', (e) => {
  const a = e.target.closest?.('a[data-ext]');
  if (a) {
    e.preventDefault();
    post('open', { url: a.getAttribute('href') });
  }
});

const sideOf = (s) => (s === 'deletions' ? 'LEFT' : 'RIGHT');
const annotationSide = (s) => (s === 'LEFT' ? 'deletions' : 'additions');
const draftKey = (d) => `${d.path}|${d.side}|${d.startLine ?? ''}-${d.line}`;

function lineLabel(line, startLine) {
  return startLine != null && startLine !== line ? `Lines ${startLine}–${line}` : `Line ${line}`;
}

// MARK: - Files

/** The FileDiffMetadata for one file: GitHub's patch has hunks only, so a git header is put back in front of it. */
function fileDiffOf(f) {
  if (f.fileDiff) return f.fileDiff;
  if (!f.patch) return null;
  const oldPath = f.previousPath || f.path;
  const head = [`diff --git a/${oldPath} b/${f.path}`];
  if (f.status === 'added') head.push('new file mode 100644');
  if (f.status === 'removed') head.push('deleted file mode 100644');
  if (f.previousPath && f.previousPath !== f.path) head.push(`rename from ${oldPath}`, `rename to ${f.path}`);
  head.push(f.status === 'added' ? '--- /dev/null' : `--- a/${oldPath}`);
  head.push(f.status === 'removed' ? '+++ /dev/null' : `+++ b/${f.path}`);
  const patch = f.patch.endsWith('\n') ? f.patch : `${f.patch}\n`;
  let fd;
  try {
    fd = processFile(`${head.join('\n')}\n${patch}`, { cacheKey: `pr:${f.path}:${f.patch.length}` });
  } catch (e) {
    post('error', { message: `${f.path}: ${e.message}` });
    return null;
  }
  f.fileDiff = fd ? supportedLanguage(fd) : fd;
  return f.fileDiff;
}

/** Files in a language this bundle has no grammar for are drawn as plain text rather than failing to highlight. */
function supportedLanguage(fd) {
  const lang = getFiletypeFromFileName(fd.name || '');
  return lang !== 'text' && !Object.prototype.hasOwnProperty.call(bundledLanguages, lang) ? setLanguageOverride(fd, 'text') : fd;
}

function changedLines(f) {
  return (f.additions || 0) + (f.deletions || 0);
}

function threadsOf(path) {
  return state.threads.filter((t) => t.path === path);
}

/** pierre redraws an annotation when its metadata object changes (it compares by identity): keep the same object while
 * nothing about it changed, so an open comment box keeps its focus and caret across a refresh. */
const metaCache = new Map();
function meta(m) {
  const key = `${m.kind}:${m.id ?? m.key ?? m.index}`;
  const hit = metaCache.get(key);
  if (hit && hit.v === m.v && hit.index === m.index) return hit;
  metaCache.set(key, m);
  return m;
}

function annotationsFor(path) {
  const out = [];
  for (const t of threadsOf(path)) {
    if (t.line == null || t.isOutdated) continue;
    out.push({ side: annotationSide(t.side), lineNumber: t.line, metadata: meta({ kind: 'thread', id: t.id, v: threadVersion(t) }) });
  }
  state.pending.forEach((c, index) => {
    if (c.path !== path) return;
    out.push({ side: annotationSide(c.side), lineNumber: c.line, metadata: meta({ kind: 'pending', index, v: `${c.path}|${c.line}|${c.body}` }) });
  });
  for (const [key, d] of state.drafts) {
    if (d.path !== path) continue;
    out.push({ side: annotationSide(d.side), lineNumber: d.line, metadata: meta({ kind: 'draft', key, v: `${d.sending}|${d.error || ''}` }) });
  }
  return out;
}

function threadVersion(t) {
  const r = state.replies.get(t.id);
  return [t.isResolved, t.comments.length, state.openResolved.has(t.id), state.busyResolve.has(t.id), r?.sending, r?.error].join('|');
}

function renderAnnotation(annotation) {
  const m = annotation.metadata;
  if (!m) return undefined;
  if (m.kind === 'thread') {
    const t = state.threads.find((x) => x.id === m.id);
    return t ? isolate(threadNode(t)) : undefined;
  }
  if (m.kind === 'pending') {
    const c = state.pending[m.index];
    return c ? isolate(pendingNode(c, m.index)) : undefined;
  }
  if (m.kind === 'draft') {
    const d = state.drafts.get(m.key);
    return d ? isolate(draftNode(m.key, d)) : undefined;
  }
  return undefined;
}

function threadNode(t) {
  const resolvedClosed = t.isResolved && !state.openResolved.has(t.id);
  const box = el('div', `thread${t.isResolved ? ' resolved' : ''}${t.isOutdated ? ' outdated' : ''}`);
  const head = el('div', 'thread-head');
  const first = t.comments[0];
  const title = el('span', 'thread-title');
  if (t.isResolved) title.append(el('span', 'tag tag-resolved', 'Resolved'));
  if (t.isOutdated) title.append(el('span', 'tag tag-outdated', 'Outdated'));
  const who = t.comments.map((c) => c.author).filter(Boolean);
  title.append(el('span', 'thread-who', resolvedClosed
    ? `${[...new Set(who)].join(', ') || 'Thread'} · ${t.comments.length} comment${t.comments.length === 1 ? '' : 's'}${t.resolvedBy ? ` · resolved by ${t.resolvedBy}` : ''}`
    : (t.line != null ? lineLabel(t.line, t.startLine) : t.originalLine != null ? `Was line ${t.originalLine}` : '')));
  head.append(title);
  const actions = el('span', 'thread-actions');
  if (t.isResolved) {
    actions.append(button(resolvedClosed ? 'Show' : 'Hide', 'link', () => {
      if (state.openResolved.has(t.id)) state.openResolved.delete(t.id);
      else state.openResolved.add(t.id);
      refreshFile(t.path);
    }));
  }
  const busy = state.busyResolve.has(t.id);
  if (t.isResolved ? t.viewerCanUnresolve : t.viewerCanResolve) {
    const b = button(busy ? '…' : t.isResolved ? 'Unresolve' : 'Resolve conversation', 'small', () => {
      state.busyResolve.add(t.id);
      refreshFile(t.path);
      post('resolve', { threadId: t.id, resolve: !t.isResolved });
    });
    b.disabled = busy;
    actions.append(b);
  }
  head.append(actions);
  box.append(head);
  if (resolvedClosed) {
    head.classList.add('clickable');
    head.addEventListener('click', () => {
      state.openResolved.add(t.id);
      refreshFile(t.path);
    });
    return box;
  }
  if (t.isOutdated && t.diffHunk) {
    const lines = t.diffHunk.split('\n').slice(-4);
    box.append(el('pre', 'hunk-quote', lines.join('\n')));
  }
  for (const c of t.comments) box.append(commentNode(c));
  if (t.commentsTruncated) box.append(el('div', 'muted', 'More comments on GitHub'));
  if (t.viewerCanReply && first?.databaseId != null) box.append(replyNode(t, first.databaseId));
  return box;
}

function commentNode(c) {
  const row = el('div', 'comment');
  row.append(avatar(c.author));
  const main = el('div', 'comment-main');
  const meta = el('div', 'comment-meta');
  meta.append(el('strong', null, c.author || 'unknown'), el('span', 'muted', ` ${ago(c.createdAt)}`));
  const body = el('div', 'md');
  body.innerHTML = markdown(c.body);
  main.append(meta, body);
  row.append(main);
  return row;
}

function replyNode(t, commentId) {
  const r = state.replies.get(t.id) || { text: '', sending: false, error: null, open: false };
  const wrap = el('div', 'reply');
  if (!r.open && !r.text) {
    const fake = el('button', 'reply-fake', 'Reply…');
    fake.type = 'button';
    fake.addEventListener('click', (e) => {
      e.stopPropagation();
      state.replies.set(t.id, { ...r, open: true });
      refreshFile(t.path, () => document.querySelector(`textarea[data-reply="${CSS.escape(t.id)}"]`)?.focus());
    });
    wrap.append(fake);
    return wrap;
  }
  const ta = el('textarea');
  ta.placeholder = 'Reply…';
  ta.rows = 2;
  ta.value = r.text;
  ta.dataset.reply = t.id;
  ta.disabled = r.sending;
  ta.addEventListener('input', () => state.replies.set(t.id, { ...(state.replies.get(t.id) || r), text: ta.value }));
  const send = () => {
    const body = ta.value.trim();
    if (!body) return;
    state.replies.set(t.id, { text: ta.value, sending: true, error: null, open: true });
    refreshFile(t.path);
    post('reply', { threadId: t.id, commentId, body });
  };
  ta.addEventListener('keydown', (e) => {
    if (e.key === 'Enter' && (e.metaKey || e.ctrlKey)) { e.preventDefault(); send(); }
    if (e.key === 'Escape') { e.preventDefault(); e.stopPropagation(); state.replies.delete(t.id); refreshFile(t.path); }
  });
  wrap.append(ta);
  if (r.error) wrap.append(el('div', 'error', r.error));
  const bar = el('div', 'box-actions');
  bar.append(button('Cancel', 'plain', () => { state.replies.delete(t.id); refreshFile(t.path); }));
  const b = button(r.sending ? 'Sending…' : 'Reply', 'primary', send);
  b.disabled = r.sending;
  bar.append(b);
  wrap.append(bar);
  return wrap;
}

function pendingNode(c, index) {
  const box = el('div', 'thread pending');
  const head = el('div', 'thread-head');
  const title = el('span', 'thread-title');
  title.append(el('span', 'tag tag-pending', 'Pending'), el('span', 'thread-who', lineLabel(c.line, c.startLine)));
  head.append(title);
  const actions = el('span', 'thread-actions');
  actions.append(button('Remove', 'small', () => post('removePending', { index })));
  head.append(actions);
  const body = el('div', 'md');
  body.innerHTML = markdown(c.body);
  box.append(head, body);
  return box;
}

function draftNode(key, d) {
  const box = el('div', 'draft');
  box.append(el('div', 'draft-label', `Comment on ${lineLabel(d.line, d.startLine).toLowerCase()}${d.side === 'LEFT' ? ' (old)' : ''}`));
  const ta = el('textarea');
  ta.placeholder = 'Leave a comment';
  ta.rows = 3;
  ta.value = d.text || '';
  ta.dataset.draft = key;
  ta.disabled = !!d.sending;
  ta.addEventListener('input', () => { d.text = ta.value; });
  const submit = (mode) => {
    const body = ta.value.trim();
    if (!body) { ta.focus(); return; }
    d.text = ta.value;
    d.sending = mode;
    d.error = null;
    refreshFile(d.path);
    post('comment', { key, path: d.path, line: d.line, side: d.side, startLine: d.startLine ?? null, startSide: d.startSide ?? null, body, mode });
  };
  ta.addEventListener('keydown', (e) => {
    if (e.key === 'Enter' && (e.metaKey || e.ctrlKey)) { e.preventDefault(); submit(state.pending.length > 0 ? 'review' : 'single'); }
    if (e.key === 'Escape') { e.preventDefault(); e.stopPropagation(); state.drafts.delete(key); refreshFile(d.path); }
  });
  box.append(ta);
  if (d.error) box.append(el('div', 'error', d.error));
  const bar = el('div', 'box-actions');
  bar.append(button('Cancel', 'plain', () => { state.drafts.delete(key); refreshFile(d.path); }));
  const reviewing = state.pending.length > 0;
  const single = button(d.sending === 'single' ? 'Sending…' : 'Add single comment', reviewing ? 'secondary' : 'primary', () => submit('single'));
  const review = button(d.sending === 'review' ? 'Adding…' : reviewing ? 'Add review comment' : 'Start a review', reviewing ? 'primary' : 'secondary', () => submit('review'));
  single.disabled = review.disabled = !!d.sending;
  if (reviewing) bar.append(single, review);
  else bar.append(review, single);
  box.append(bar);
  return box;
}

function openDraft(path, range) {
  if (!range) return;
  const endSide = range.endSide || range.side;
  const lo = Math.min(range.start, range.end), hi = Math.max(range.start, range.end);
  const d = {
    path,
    line: hi,
    side: sideOf(range.start <= range.end ? endSide : range.side),
    startLine: lo !== hi ? lo : null,
    startSide: lo !== hi ? sideOf(range.start <= range.end ? range.side : endSide) : null,
    text: '',
    sending: false,
    error: null,
  };
  const key = draftKey(d);
  if (!state.drafts.has(key)) state.drafts.set(key, d);
  refreshFile(path, () => document.querySelector(`textarea[data-draft="${CSS.escape(key)}"]`)?.focus());
}

// MARK: - Layout

const root = () => document.getElementById('files');

function fileSection(f) {
  const sec = el('section', 'file');
  sec.dataset.path = f.path;
  const head = el('header', 'file-head');
  const chevron = el('span', 'chevron', '›');
  head.append(chevron);
  const status = { added: 'A', removed: 'D', renamed: 'R', copied: 'C' }[f.status] || 'M';
  head.append(el('span', `status status-${status}`, status));
  const name = el('span', 'file-name');
  if (f.previousPath && f.previousPath !== f.path) name.append(el('span', 'muted', `${f.previousPath} → `));
  name.append(document.createTextNode(f.path));
  head.append(name);
  const n = threadsOf(f.path);
  const open = n.filter((t) => !t.isResolved).length;
  if (n.length) head.append(el('span', 'file-threads', `${open ? `${open} open` : 'resolved'} · ${n.length} thread${n.length === 1 ? '' : 's'}`));
  const stat = el('span', 'file-stat');
  stat.append(el('span', 'add', `+${f.additions || 0}`), el('span', 'del', ` −${f.deletions || 0}`));
  head.append(stat);
  if (f.url) head.append(button('GitHub', 'small', () => post('open', { url: f.url })));
  head.addEventListener('click', () => {
    if (state.collapsed.has(f.path)) state.collapsed.delete(f.path);
    else state.collapsed.add(f.path);
    applyCollapse(sec, f);
  });
  const body = el('div', 'file-body');
  sec.append(head, body);
  applyCollapse(sec, f);
  return sec;
}

function applyCollapse(sec, f) {
  const collapsed = state.collapsed.has(f.path);
  sec.classList.toggle('collapsed', collapsed);
  if (!collapsed) observer.observe(sec);
}

function fillBody(sec, f) {
  const body = sec.querySelector('.file-body');
  if (state.rendered.has(f.path)) return;
  body.textContent = '';
  const outdated = threadsOf(f.path).filter((t) => t.line == null || t.isOutdated);
  if (outdated.length) {
    const list = el('div', 'outdated-list');
    for (const t of outdated) list.append(isolate(threadNode(t)));
    body.append(list);
  }
  const fd = fileDiffOf(f);
  if (!fd) {
    const row = el('div', 'no-patch');
    row.append(el('span', null, f.binary ? 'Binary file not shown.' : f.tooLarge ? 'This diff is too large to show here.' : 'No changes to show.'));
    if (f.url) row.append(button('Open on GitHub', 'small', () => post('open', { url: f.url })));
    body.append(row);
    state.rendered.set(f.path, { inst: null, body });
    return;
  }
  const holder = el('div', 'diff-holder');
  body.append(holder);
  const inst = new FileDiff({
    theme: { dark: 'pierre-dark', light: 'pierre-light' },
    themeType: state.theme,
    diffStyle: state.diffStyle,
    diffIndicators: 'classic',
    hunkSeparators: 'line-info',
    lineDiffType: 'word-alt',
    overflow: 'scroll',
    disableFileHeader: true,
    enableLineSelection: true,
    enableGutterUtility: true,
    lineHoverHighlight: 'number',
    onGutterUtilityClick: (range) => openDraft(f.path, range),
    renderAnnotation,
  });
  try {
    inst.render({ fileDiff: fd, containerWrapper: holder, lineAnnotations: annotationsFor(f.path) });
  } catch (e) {
    post('error', { message: `${f.path}: ${e.message}` });
  }
  state.rendered.set(f.path, { inst, body });
}

/** Redraws one file's annotations (and its outdated list), then runs `after` once the DOM has them. */
function refreshFile(path, after) {
  const r = state.rendered.get(path);
  const f = state.files.find((x) => x.path === path);
  if (!r || !f) return after?.();
  const sec = r.body.closest('section');
  const outdated = threadsOf(path).filter((t) => t.line == null || t.isOutdated);
  const oldList = r.body.querySelector('.outdated-list');
  if (outdated.length || oldList) {
    const list = el('div', 'outdated-list');
    for (const t of outdated) list.append(isolate(threadNode(t)));
    if (oldList) oldList.replaceWith(list);
    else r.body.prepend(list);
    if (!outdated.length) list.remove();
  }
  if (r.inst) {
    r.inst.setLineAnnotations(annotationsFor(path));
    r.inst.rerender();
  }
  const head = sec?.querySelector('.file-threads');
  if (head) {
    const n = threadsOf(path);
    const open = n.filter((t) => !t.isResolved).length;
    head.textContent = `${open ? `${open} open` : 'resolved'} · ${n.length} thread${n.length === 1 ? '' : 's'}`;
  }
  if (after) requestAnimationFrame(() => requestAnimationFrame(after));
}

const observer = new IntersectionObserver((entries) => {
  for (const e of entries) {
    if (!e.isIntersecting) continue;
    const sec = e.target;
    const f = state.files.find((x) => x.path === sec.dataset.path);
    if (f && !state.collapsed.has(f.path)) {
      fillBody(sec, f);
      observer.unobserve(sec);
    }
  }
}, { rootMargin: '1500px 0px' });

function summary() {
  const bar = document.getElementById('summary');
  bar.textContent = '';
  const adds = state.files.reduce((a, f) => a + (f.additions || 0), 0);
  const dels = state.files.reduce((a, f) => a + (f.deletions || 0), 0);
  const text = el('span', 'summary-text');
  text.append(document.createTextNode(`${state.files.length} file${state.files.length === 1 ? '' : 's'} changed  `),
    el('span', 'add', `+${adds}`), el('span', 'del', ` −${dels}`));
  const hint = el('span', 'muted hint', 'Hover a line number and press + to comment; drag to pick lines.');
  const seg = el('span', 'seg');
  for (const s of ['unified', 'split']) {
    const b = button(s === 'split' ? 'Split' : 'Unified', state.diffStyle === s ? 'on' : '', () => {
      if (state.diffStyle === s) return;
      post('diffStyle', { style: s });
      setDiffStyle(s);
    });
    seg.append(b);
  }
  const all = button(state.collapsed.size === state.files.length ? 'Expand all' : 'Collapse all', 'small', () => {
    if (state.collapsed.size === state.files.length) state.collapsed.clear();
    else for (const f of state.files) state.collapsed.add(f.path);
    for (const sec of root().children) {
      const f = state.files.find((x) => x.path === sec.dataset.path);
      if (f) applyCollapse(sec, f);
    }
    summary();
  });
  bar.append(text, hint, el('span', 'spacer'), all, seg);
}

function setDiffStyle(s) {
  state.diffStyle = s;
  for (const r of state.rendered.values()) {
    if (!r.inst) continue;
    r.inst.setOptions({ ...r.inst.options, diffStyle: s });
    r.inst.rerender();
  }
  summary();
}

function cleanUp() {
  for (const r of state.rendered.values()) r.inst?.cleanUp();
  state.rendered.clear();
  observer.disconnect();
  root().textContent = '';
}

// MARK: - The bridge

window.prDiff = {
  render(payload) {
    cleanUp();
    state.prUrl = payload.prUrl || '';
    state.threads = payload.threads || [];
    state.pending = payload.pending || [];
    state.diffStyle = payload.diffStyle === 'unified' ? 'unified' : 'split';
    setTheme(payload.theme);
    state.collapsed.clear();
    if (payload.rawDiff) {
      const parsed = parsePatchFiles(payload.rawDiff).flatMap((p) => p.files);
      const meta = new Map((payload.files || []).map((f) => [f.path, f]));
      state.files = parsed.map((parsedFd) => {
        const fd = supportedLanguage(parsedFd);
        const m = meta.get(fd.name) || {};
        let adds = 0, dels = 0;
        for (const h of fd.hunks || []) { adds += h.additionLines || 0; dels += h.deletionLines || 0; }
        return { path: fd.name, previousPath: fd.prevName || null, status: m.status || (fd.type === 'new' ? 'added' : fd.type === 'deleted' ? 'removed' : 'modified'),
          additions: m.additions ?? adds, deletions: m.deletions ?? dels, patch: null, binary: false, tooLarge: false, url: m.url, fileDiff: fd };
      });
    } else {
      state.files = (payload.files || []).map((f) => ({ ...f }));
    }
    for (const f of state.files) if (changedLines(f) > LARGE_LINES) state.collapsed.add(f.path);
    document.getElementById('empty').hidden = state.files.length > 0;
    for (const f of state.files) root().append(fileSection(f));
    summary();
  },
  update({ threads, pending }) {
    if (threads) state.threads = threads;
    if (pending) state.pending = pending;
    for (const path of state.rendered.keys()) refreshFile(path);
    // A file that wasn't drawn yet picks the new lists up when it is.
  },
  setTheme,
  setDiffStyle,
  draftDone(key, error) {
    const d = state.drafts.get(key);
    if (!d) return;
    if (error) { d.sending = false; d.error = error; } else state.drafts.delete(key);
    refreshFile(d.path);
  },
  replyDone(threadId, error) {
    const t = state.threads.find((x) => x.id === threadId);
    if (error) {
      const r = state.replies.get(threadId);
      if (r) state.replies.set(threadId, { ...r, sending: false, error });
    } else state.replies.delete(threadId);
    if (t) refreshFile(t.path);
  },
  resolveDone(threadId, error) {
    state.busyResolve.delete(threadId);
    const t = state.threads.find((x) => x.id === threadId);
    if (t) refreshFile(t.path);
    if (error) post('error', { message: error });
  },
  /** Opens a comment box as the gutter's + does (`range` as pierre gives it: start, end, side, endSide). For tests and renders. */
  openDraft(path, range) {
    openDraft(path, range);
  },
  /** For tests and renders: how many files are drawn, and how many annotations are on screen. */
  stats() {
    return { files: state.files.length, rendered: state.rendered.size, annotations: document.querySelectorAll('.thread, .draft').length };
  },
};

function setTheme(t) {
  state.theme = t === 'dark' ? 'dark' : 'light';
  document.documentElement.dataset.theme = state.theme;
  for (const r of state.rendered.values()) r.inst?.setThemeType(state.theme);
}

post('ready');
