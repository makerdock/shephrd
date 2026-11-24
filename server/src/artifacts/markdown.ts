/**
 * Markdown → HTML for artifacts, so a plain `.md` an agent publishes still opens as a readable page. Small and strict on
 * purpose (no dependency): headings, paragraphs, emphasis, inline code, links, images, fenced code, block quotes,
 * ordered/unordered/task lists (nested by indent), GFM tables and rules. Every piece of text is HTML-escaped, raw HTML in
 * the Markdown is shown as text, and only `http(s):`, `mailto:`, `#…`, relative and `data:image/…` URLs become links or
 * images. The page it makes is self-contained (inline CSS, light and dark).
 */

export function escapeHtml(s: string): string {
  return s.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;').replace(/'/g, '&#39;');
}

/** A URL safe to put in `href`/`src`, or null. */
export function safeUrl(raw: string, kind: 'link' | 'image' = 'link'): string | null {
  const url = raw.trim();
  if (!url) return null;
  if (kind === 'image' && /^data:image\/(png|jpe?g|gif|webp|svg\+xml);/i.test(url)) return url;
  if (/^(https?:|mailto:)/i.test(url)) return url;
  // Relative or anchor: no scheme at all (a colon before the first / ? # would be one).
  if (!/^[^/?#]*:/.test(url) && !url.startsWith('//')) return url;
  return null;
}

/** Inline Markdown on one block of already-joined text. */
export function renderInline(src: string): string {
  // Code spans first: their content is literal.
  const out: string[] = [];
  const re = /(`+)([\s\S]*?[^`])\1(?!`)/g;
  let last = 0;
  for (let m = re.exec(src); m; m = re.exec(src)) {
    out.push(inlineText(src.slice(last, m.index)));
    out.push(`<code>${escapeHtml(m[2]!.trim())}</code>`);
    last = m.index + m[0].length;
  }
  out.push(inlineText(src.slice(last)));
  return out.join('');
}

function inlineText(src: string): string {
  let s = escapeHtml(src);
  // Images and links, on escaped text (the URL's `&` is now `&amp;`, which is still a valid attribute value).
  s = s.replace(/!\[([^\]]*)\]\(([^)\s]+)(?:\s+&quot;[^&]*&quot;)?\)/g, (all, alt: string, url: string) => {
    const u = safeUrl(unescape(url), 'image');
    return u ? `<img alt="${alt}" src="${escapeHtml(u)}">` : all;
  });
  s = s.replace(/\[([^\]]+)\]\(([^)\s]+)(?:\s+&quot;[^&]*&quot;)?\)/g, (all, text: string, url: string) => {
    const u = safeUrl(unescape(url));
    return u ? `<a href="${escapeHtml(u)}">${text}</a>` : all;
  });
  // Bare URLs (not already inside an attribute or link text).
  s = s.replace(/(^|[\s(])(https?:\/\/[^\s<)]+)/g, (_all, pre: string, url: string) => `${pre}<a href="${url}">${url}</a>`);
  s = s.replace(/(\*\*|__)(?=\S)([\s\S]*?\S)\1/g, '<strong>$2</strong>');
  s = s.replace(/(^|[^\w*])\*(?=\S)([^*]*?\S)\*(?!\*)/g, '$1<em>$2</em>');
  s = s.replace(/(^|[^\w])_(?=\S)([^_]*?\S)_(?!\w)/g, '$1<em>$2</em>');
  s = s.replace(/~~(?=\S)([\s\S]*?\S)~~/g, '<del>$1</del>');
  s = s.replace(/ {2,}\n|\\\n/g, '<br>\n');
  return s;
}

const unescape = (s: string) => s.replace(/&amp;/g, '&').replace(/&quot;/g, '"').replace(/&#39;/g, "'").replace(/&lt;/g, '<').replace(/&gt;/g, '>');

const slug = (s: string) =>
  s
    .toLowerCase()
    .replace(/<[^>]+>/g, '')
    .replace(/&[a-z#0-9]+;/g, '')
    .replace(/[^\w\s-]/g, '')
    .trim()
    .replace(/\s+/g, '-');

const isRule = (l: string) => /^ {0,3}([-*_])(\s*\1){2,}\s*$/.test(l);
const fenceOf = (l: string) => /^ {0,3}(`{3,}|~{3,})\s*([\w+-]*)/.exec(l);
const listItem = (l: string) => /^(\s*)([-*+]|\d{1,9}[.)])\s+(.*)$/.exec(l);
const isTableDelimiter = (l: string) => /^\s*\|?\s*:?-{1,}:?\s*(\|\s*:?-{1,}:?\s*)*\|?\s*$/.test(l) && l.includes('-');
const cells = (l: string) => {
  let t = l.trim();
  if (t.startsWith('|')) t = t.slice(1);
  if (t.endsWith('|') && !t.endsWith('\\|')) t = t.slice(0, -1);
  return t.split(/(?<!\\)\|/).map((c) => c.trim().replace(/\\\|/g, '|'));
};

/** Markdown → an HTML fragment (the page body). */
export function renderMarkdown(md: string): string {
  const lines = md.replace(/\r\n?/g, '\n').replace(/\t/g, '    ').split('\n');
  return blocks(lines);
}

function blocks(lines: string[]): string {
  const html: string[] = [];
  let i = 0;
  const startsBlock = (l: string, next?: string) =>
    /^ {0,3}#{1,6}(\s|$)/.test(l) || !!fenceOf(l) || /^ {0,3}>/.test(l) || isRule(l) || !!listItem(l) || (l.includes('|') && next !== undefined && isTableDelimiter(next));

  while (i < lines.length) {
    const line = lines[i]!;
    if (!line.trim()) {
      i++;
      continue;
    }
    const fence = fenceOf(line);
    if (fence) {
      const marker = fence[1]!;
      const lang = fence[2] ?? '';
      const body: string[] = [];
      i++;
      while (i < lines.length && !lines[i]!.trim().startsWith(marker)) body.push(lines[i++]!);
      i++; // the closing fence (or the end)
      html.push(`<pre><code${lang ? ` class="language-${escapeHtml(lang)}"` : ''}>${escapeHtml(body.join('\n'))}</code></pre>`);
      continue;
    }
    const h = /^ {0,3}(#{1,6})\s+(.*?)\s*#*\s*$/.exec(line);
    if (h) {
      const n = h[1]!.length;
      const inner = renderInline(h[2]!);
      html.push(`<h${n} id="${slug(inner)}">${inner}</h${n}>`);
      i++;
      continue;
    }
    if (isRule(line)) {
      html.push('<hr>');
      i++;
      continue;
    }
    if (/^ {0,3}>/.test(line)) {
      const body: string[] = [];
      while (i < lines.length && lines[i]!.trim() && /^ {0,3}>/.test(lines[i]!)) body.push(lines[i++]!.replace(/^ {0,3}> ?/, ''));
      html.push(`<blockquote>${blocks(body)}</blockquote>`);
      continue;
    }
    if (line.includes('|') && i + 1 < lines.length && isTableDelimiter(lines[i + 1]!)) {
      const head = cells(line);
      const aligns = cells(lines[i + 1]!).map((c) => (c.startsWith(':') && c.endsWith(':') ? 'center' : c.endsWith(':') ? 'right' : c.startsWith(':') ? 'left' : ''));
      i += 2;
      const rows: string[][] = [];
      while (i < lines.length && lines[i]!.trim() && lines[i]!.includes('|')) rows.push(cells(lines[i++]!));
      const td = (tag: string, c: string, k: number) => `<${tag}${aligns[k] ? ` style="text-align:${aligns[k]}"` : ''}>${renderInline(c)}</${tag}>`;
      html.push(
        `<div class="table"><table><thead><tr>${head.map((c, k) => td('th', c, k)).join('')}</tr></thead><tbody>${rows
          .map((r) => `<tr>${head.map((_c, k) => td('td', r[k] ?? '', k)).join('')}</tr>`)
          .join('')}</tbody></table></div>`,
      );
      continue;
    }
    const li = listItem(line);
    if (li) {
      const end = listEnd(lines, i, li[1]!.length);
      html.push(list(lines.slice(i, end)));
      i = end;
      continue;
    }
    const para: string[] = [];
    while (i < lines.length && lines[i]!.trim() && !(para.length && startsBlock(lines[i]!, lines[i + 1]))) para.push(lines[i++]!.trim() + (/ {2,}$/.test(lines[i - 1]!) ? '  ' : ''));
    html.push(`<p>${renderInline(para.join('\n'))}</p>`);
  }
  return html.join('\n');
}

/** Where a list that starts at `start` (indent `indent`) ends: the first line that is neither a deeper line, an item at
 * that indent, nor a blank line followed by one of those. */
function listEnd(lines: string[], start: number, indent: number): number {
  let i = start + 1;
  while (i < lines.length) {
    const l = lines[i]!;
    if (!l.trim()) {
      const next = lines[i + 1];
      if (next !== undefined && next.trim() && (lead(next) > indent || (listItem(next) && lead(next) === indent && sameType(next, lines[start]!)))) {
        i++;
        continue;
      }
      break;
    }
    if (lead(l) > indent || (listItem(l) && (lead(l) > indent || sameType(l, lines[start]!)))) {
      i++;
      continue;
    }
    // A lazy continuation line of the previous item's paragraph.
    if (!listItem(l) && lead(l) <= indent && !fenceOf(l) && !/^ {0,3}(#|>)/.test(l) && lines[i - 1]!.trim()) {
      i++;
      continue;
    }
    break;
  }
  return i;
}

const lead = (l: string) => l.length - l.trimStart().length;
/** Both bullets, or both numbered: a switch starts a new list. */
const sameType = (a: string, b: string) => /\d/.test(listItem(a)![2]!) === /\d/.test(listItem(b)![2]!);

function list(lines: string[]): string {
  const first = listItem(lines[0]!)!;
  const indent = first[1]!.length;
  const ordered = /\d/.test(first[2]!);
  const items: string[][] = [];
  for (const l of lines) {
    const m = listItem(l);
    if (m && m[1]!.length === indent) items.push([m[3]!]);
    else items.at(-1)!.push(l.trim() ? l.slice(Math.min(lead(l), indent + 2)) : '');
  }
  const start = ordered ? Number(first[2]!.slice(0, -1)) : 1;
  const tag = ordered ? 'ol' : 'ul';
  const body = items
    .map((it) => {
      let head = it[0]!;
      let box = '';
      const task = /^\[([ xX])\]\s+(.*)$/.exec(head);
      if (task) {
        box = `<input type="checkbox" disabled${task[1] !== ' ' ? ' checked' : ''}> `;
        head = task[2]!;
      }
      const rest = it.slice(1);
      const firstBlock: string[] = [head];
      let k = 0;
      while (k < rest.length && rest[k]!.trim() && !listItem(rest[k]!) && !fenceOf(rest[k]!)) firstBlock.push(rest[k++]!.trim());
      const nested = rest.slice(k);
      return `<li${task ? ' class="task"' : ''}>${box}${renderInline(firstBlock.join('\n'))}${nested.some((l) => l.trim()) ? blocks(nested) : ''}</li>`;
    })
    .join('');
  return `<${tag}${ordered && start !== 1 ? ` start="${start}"` : ''}>${body}</${tag}>`;
}

const PAGE_CSS = `
:root{color-scheme:light dark;--fg:#1d2420;--muted:#5d675f;--bg:#fbfaf6;--line:#e3e1d8;--code:#f1efe7;--accent:#2f6b4f}
@media (prefers-color-scheme:dark){:root{--fg:#ecebe4;--muted:#a3aba4;--bg:#121614;--line:#2b322e;--code:#1b211e;--accent:#b8e07a}}
*{box-sizing:border-box}html{-webkit-text-size-adjust:100%}
body{margin:0;background:var(--bg);color:var(--fg);font:16px/1.6 -apple-system,BlinkMacSystemFont,"Helvetica Neue",sans-serif}
main{max-width:760px;margin:0 auto;padding:32px 22px 64px}
h1,h2,h3,h4{line-height:1.25;margin:1.6em 0 .5em}h1{font-size:1.9em;margin-top:.2em}h2{font-size:1.4em;padding-bottom:.25em;border-bottom:1px solid var(--line)}h3{font-size:1.15em}
p,ul,ol,blockquote,pre,.table{margin:0 0 1em}a{color:var(--accent)}img{max-width:100%}
code{font:.9em ui-monospace,SFMono-Regular,Menlo,monospace;background:var(--code);padding:.1em .35em;border-radius:4px}
pre{background:var(--code);padding:14px 16px;border-radius:8px;overflow:auto}pre code{background:none;padding:0}
blockquote{margin-left:0;padding-left:14px;border-left:3px solid var(--line);color:var(--muted)}
hr{border:0;border-top:1px solid var(--line);margin:2em 0}
.table{overflow-x:auto}table{border-collapse:collapse;width:100%;font-size:.94em}th,td{border:1px solid var(--line);padding:6px 10px;text-align:left;vertical-align:top}th{background:var(--code)}
li.task{list-style:none;margin-left:-1.3em}li.task input{margin-right:.4em}
`;

/** A whole self-contained page for a Markdown artifact. */
export function markdownPage(title: string, md: string): string {
  return `<!doctype html>
<html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
<title>${escapeHtml(title)}</title><style>${PAGE_CSS}</style></head>
<body><main>
${renderMarkdown(md)}
</main></body></html>
`;
}
