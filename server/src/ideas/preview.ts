import { execFile } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { promisify } from 'node:util';
import type { IdeaItemId } from '@shephrd/shared';
import { escapeHtml, renderMarkdown } from '../artifacts/markdown.ts';

/**
 * Every idea step ends with an image the user can see (visual proof, like a Session's PR): the step's **preview**.
 *
 * - Research, PRD, User flows and Screens write a Markdown doc. Their preview is `<doc folder>/previews/<DOC>.png`
 *   (`previewPath`): `docs/previews/PRD.png`, `research/previews/RESEARCH.png`. The flows and screens agents are asked
 *   to draw it themselves (a flow diagram, a screen map: prompts.ts); when a step finishes without one, Shephrd renders
 *   a summary card of the doc (`previewCardHtml`) off-screen with macOS Quick Look (`qlmanage -t`, no window) instead.
 * - The design system's preview is `design/brand/preview.png` (`DESIGN_PREVIEW`), the same way, from DESIGN.md.
 * - The landing page and the logos already are images: their preview is their first one (home.ts `previewOf`).
 *
 * A preview is at most `PREVIEW_MAX_BYTES` (8 MB), so it never pushes a publish past the 25 MB artifact limit.
 * `IdeaItem.preview` carries its URL to the idea page and the item's "Needs you" cards.
 */

/** A preview over this many bytes is not used (the artifact publish limit is 25 MB). */
export const PREVIEW_MAX_BYTES = 8 * 1024 * 1024;
/** The design system's preview, beside DESIGN.md (inside the brand folder, so it is one of the brand item's files). */
export const DESIGN_PREVIEW = 'design/brand/preview.png';
/** The rendered card's size in pixels (square: Quick Look thumbnails are). */
export const CARD_PX = 1200;

/** The items whose output is a Markdown doc, so their preview is a separate image. */
export const DOC_PREVIEW_ITEMS: readonly IdeaItemId[] = ['research', 'prd', 'flows', 'screens'];

/** `docs/PRD.md` → `docs/previews/PRD.png`; a folder path → `<folder>/preview.png`. */
export function previewPath(rel: string): string {
  const clean = rel.replace(/\/+$/, '');
  if (rel.endsWith('/') || !path.extname(clean)) return `${clean}/preview.png`;
  const dir = path.posix.dirname(clean);
  const base = path.posix.basename(clean, path.posix.extname(clean));
  return `${dir === '.' ? '' : `${dir}/`}previews/${base}.png`;
}

/** The PNG at `full` when it is a real, non-empty PNG under the size cap (written at or after `since` when given). */
export function usablePreview(full: string, since: number | null = null): boolean {
  try {
    // lstat: a symlink (which could lead out of the idea) is not a preview.
    const st = fs.lstatSync(full);
    if (!st.isFile() || st.size < 64 || st.size > PREVIEW_MAX_BYTES) return false;
    if (since !== null && st.mtimeMs < since - 1000) return false;
    const fd = fs.openSync(full, 'r');
    try {
      const head = Buffer.alloc(8);
      fs.readSync(fd, head, 0, 8, 0);
      return head.equals(Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]));
    } finally {
      fs.closeSync(fd);
    }
  } catch {
    return false;
  }
}

/** At most this much of the doc goes on the card: the top of it is what fits anyway. */
const CARD_MD_CHARS = 2600;

/** The doc's top, cut at a line boundary, without its first `# ` title (the card has its own). */
export function cardMarkdown(md: string): string {
  const lines = md.replace(/\r\n?/g, '\n').split('\n');
  const firstTitle = lines.findIndex((l) => /^#\s/.test(l));
  if (firstTitle !== -1 && lines.slice(0, firstTitle).every((l) => !l.trim())) lines.splice(firstTitle, 1);
  let out = '';
  for (const l of lines) {
    if (out.length + l.length + 1 > CARD_MD_CHARS) break;
    out += `${l}\n`;
  }
  return out.trim();
}

/**
 * The summary card for a doc step: the step and the idea's name over the top of the doc, rendered, fading out at the
 * bottom. Self-contained (inline CSS, no fonts or network), light, `CARD_PX` square.
 */
export function previewCardHtml(opts: { ideaName: string; label: string; file: string; md: string }): string {
  return `<!doctype html>
<html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width">
<title>${escapeHtml(`${opts.label} · ${opts.ideaName}`)}</title>
<style>
*{box-sizing:border-box}
html,body{margin:0;width:100%;height:100vh;overflow:hidden;background:#f4f1e8}
body{font:19px/1.5 -apple-system,BlinkMacSystemFont,"Helvetica Neue",sans-serif;color:#1d2420;padding:44px}
.card{position:relative;height:100%;background:#fffdf7;border:1px solid #e3e1d8;border-radius:28px;padding:44px 52px;overflow:hidden;box-shadow:0 8px 30px rgba(29,36,32,.08)}
.top{display:flex;align-items:center;gap:14px;margin-bottom:10px}
.pill{font-size:17px;font-weight:600;letter-spacing:.02em;text-transform:uppercase;color:#2f6b4f;background:#e4efe7;border-radius:999px;padding:6px 16px}
.file{font:16px ui-monospace,SFMono-Regular,Menlo,monospace;color:#7a827c}
h1.name{font-size:46px;line-height:1.15;margin:8px 0 22px}
.doc h1{font-size:30px}.doc h2{font-size:26px;margin:26px 0 8px;padding-bottom:4px;border-bottom:1px solid #e3e1d8}.doc h3{font-size:22px;margin:20px 0 6px}
.doc p,.doc ul,.doc ol,.doc blockquote{margin:0 0 12px}.doc ul,.doc ol{padding-left:28px}
.doc table{border-collapse:collapse;width:100%;font-size:17px;margin-bottom:14px}.doc th,.doc td{border:1px solid #e3e1d8;padding:5px 9px;text-align:left;vertical-align:top}.doc th{background:#f1efe7}
.doc code{font:.88em ui-monospace,Menlo,monospace;background:#f1efe7;padding:1px 6px;border-radius:5px}
.doc img{display:none}.doc a{color:#2f6b4f;text-decoration:none}
.fade{position:absolute;left:0;right:0;bottom:0;height:220px;background:linear-gradient(rgba(255,253,247,0),#fffdf7 78%)}
</style></head>
<body><div class="card">
<div class="top"><span class="pill">${escapeHtml(opts.label)}</span><span class="file">${escapeHtml(opts.file)}</span></div>
<h1 class="name">${escapeHtml(opts.ideaName)}</h1>
<div class="doc">${renderMarkdown(cardMarkdown(opts.md))}</div>
<div class="fade"></div>
</div></body></html>
`;
}

/** Renders a self-contained HTML page to a PNG at `out`; true when it did. */
export type PreviewRenderer = (html: string, out: string) => Promise<boolean>;

const run = promisify(execFile);

/**
 * The default renderer: macOS Quick Look (`qlmanage -t`), which lays the page out with WebKit off-screen (no window, no
 * focus change) and writes a `CARD_PX` thumbnail of its top. False off macOS or when it fails.
 */
export const quickLookRender: PreviewRenderer = async (html, out) => {
  if (process.platform !== 'darwin') return false;
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'shephrd-preview-'));
  try {
    const page = path.join(tmp, 'card.html');
    fs.writeFileSync(page, html);
    await run('/usr/bin/qlmanage', ['-t', '-s', String(CARD_PX), '-o', tmp, page], { timeout: 30_000 });
    const png = path.join(tmp, 'card.html.png');
    if (!usablePreview(png)) return false;
    fs.mkdirSync(path.dirname(out), { recursive: true });
    fs.copyFileSync(png, out);
    return true;
  } catch {
    return false;
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
};

/**
 * The step's preview at `out` (idea-relative): the agent's own when it drew one since `since`, else a summary card of
 * the doc at `doc` rendered now. Its idea-relative path, or null when there is no doc or it could not be rendered (the
 * step still finishes: a preview never blocks the checklist).
 */
export async function ensurePreview(
  root: string,
  doc: string,
  opts: { ideaName: string; label: string; since?: number | null; out?: string },
  render: PreviewRenderer = quickLookRender,
): Promise<string | null> {
  const out = opts.out ?? previewPath(doc);
  const full = path.join(root, out);
  if (usablePreview(full, opts.since ?? null)) return out;
  let md: string;
  try {
    md = fs.readFileSync(path.join(root, doc), 'utf8');
  } catch {
    return null;
  }
  if (!md.trim()) return null;
  const ok = await render(previewCardHtml({ ideaName: opts.ideaName, label: opts.label, file: doc, md }), full);
  return ok && usablePreview(full) ? out : null;
}
