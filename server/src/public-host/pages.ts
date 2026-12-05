import type { Artifact } from '@shephrd/shared';

/** The public host's HTML: the password page, the index, and the shell around one artifact's sandboxed frame. All server-rendered, no inline script. */

export const esc = (s: string) => s.replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c]!);

const doc = (title: string, body: string, opts: { script?: string; bodyAttrs?: string; css?: boolean } = {}) =>
  `<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1">` +
  `<meta name="robots" content="noindex, nofollow"><link rel="icon" href="data:,"><title>${esc(title)}</title><link rel="stylesheet" href="/_/app.css"></head>` +
  `<body${opts.bodyAttrs ? ` ${opts.bodyAttrs}` : ''}>${body}${opts.script ? `<script src="/_/${opts.script}.js"></script>` : ''}</body></html>`;

export function gatePage(): string {
  return doc(
    'Shephrd artifacts',
    `<main class="center"><form class="card" id="gate" autocomplete="off">
      <h1>Shephrd artifacts</h1>
      <p>Enter the viewer password to open the pages. This browser remembers it.</p>
      <input type="password" id="pw" placeholder="Password" autocomplete="current-password" autofocus required>
      <button type="submit">Open</button>
      <div class="err" id="err" role="alert"></div>
    </form></main>`,
    { script: 'gate' },
  );
}

export interface IndexRow {
  artifact: Artifact;
  workspace: string;
}

const KIND_LABEL: Record<string, string> = { report: 'Report', plan: 'Plan', mockup: 'Mockup', dashboard: 'Dashboard', comparison: 'Comparison', other: 'Page' };
const when = (t: number) => new Date(t).toISOString().slice(0, 16).replace('T', ' ') + ' UTC';

export function indexPage(rows: IndexRow[]): string {
  const items = rows
    .map(
      ({ artifact: a, workspace }) =>
        `<li class="item"><a class="t" href="/a/${a.id}">${esc(a.title)}</a>` +
        `<div class="m"><span class="tag">${esc(KIND_LABEL[a.kind] ?? 'Page')}</span>${esc(workspace)}${a.ownerName ? ` · ${esc(a.ownerName)}` : ''} · v${a.version} · ${when(a.updatedAt)}</div>` +
        (a.summary ? `<div class="s">${esc(a.summary)}</div>` : '') +
        `</li>`,
    )
    .join('');
  return doc(
    'Shephrd artifacts',
    `<main class="page"><h1>Artifacts</h1><p class="sub">${rows.length ? `${rows.length} published page${rows.length === 1 ? '' : 's'}. Open one and use the toolbar in its corner to leave a comment.` : 'Nothing is published yet.'}</p>` +
      (rows.length ? `<input type="text" id="filter" class="filter" placeholder="Filter…" autocomplete="off">` : '') +
      `<ul class="list">${items}</ul></main>`,
    { script: rows.length ? 'index' : undefined },
  );
}

/** One artifact: a bar and the sandboxed frame. `cap` puts the capability in the frame's URL. */
export function shellPage(a: Artifact, cap: string): string {
  return doc(
    a.title,
    `<header class="bar"><a href="/">← All artifacts</a><span class="title">${esc(a.title)}</span><span class="who"><span id="who-name"></span><a href="#" id="change-name">change name</a></span></header>` +
      `<iframe id="frame" title="${esc(a.title)}" src="/c/${cap}/${a.id}/" sandbox="allow-scripts allow-popups allow-popups-to-escape-sandbox allow-modals" referrerpolicy="no-referrer"></iframe>` +
      `<div class="modal" id="name-modal"><form class="card" id="name-form" autocomplete="off"><h1>Who is commenting?</h1><p>Your name goes with each comment so the team knows who said it. It is remembered in this browser.</p>` +
      `<input type="text" id="name" maxlength="60" placeholder="Your name" required><button type="submit">Save and send</button></form></div>` +
      `<div class="toast" id="toast" role="status"></div>`,
    { script: 'shell', bodyAttrs: `class="shell" data-artifact="${a.id}" data-version="${a.version}"` },
  );
}
