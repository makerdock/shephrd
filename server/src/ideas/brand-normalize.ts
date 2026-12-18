import fs from 'node:fs';
import path from 'node:path';
import { Resvg } from '@resvg/resvg-js';

/**
 * Brand normaliser: whatever layout the logo agent left under `design/brand/`, make the canonical one the pipeline
 * counts (`option-{1,2,3}/{brand.json, logo.png}`), without touching a file that is there.
 *
 * Sources, in order, for each option slot that is not complete yet:
 *  1. the slot's own folder (`option-N/` with an SVG but no `logo.png`, or a `logo.png` without `brand.json`);
 *  2. numbered folders `NN-name/` (sorted by number, e.g. `01-thread/`, each with `mark.svg`, `mono.svg`, `DESIGN.md`, tokens);
 *  3. loose SVGs in `design/brand/` (sorted by filename; variants such as `-mono` / `-dark` last), named by the `alt`
 *     text of `logo-options.html` when it has one.
 *
 * It only ever copies and writes new files (originals stay), is idempotent (a complete slot is never rewritten), and
 * writes `brand.json` last, so an interrupted run is finished by the next one. The PNG is rendered from the SVG with
 * resvg (`@resvg/resvg-js`, already a server dependency: prebuilt binary, no browser), 1024px wide on white; a render
 * that throws leaves the slot empty. `brand.json` lists the SVG (`svg`) next to `logo.png`: the vector stays the source of
 * truth for later stages.
 */

export const BRAND_OPTIONS = 3;
export const BRAND_EXPECTED = 'design/brand/option-{1,2,3}/{brand.json,logo.png}';
const BRAND_DIR = 'design/brand';
const PNG_MAGIC = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
const MAX_SVG_BYTES = 4 * 1024 * 1024;
const HEX = /^#[0-9a-f]{6}$/i;
const VARIANT = /(^|[-_. ])(mono|dark|light|reverse|reversed|white|black|inverse|favicon)([-_. ]|$)/i;

const lstat = (f: string) => {
  try {
    return fs.lstatSync(f);
  } catch {
    return null;
  }
};
const isFile = (f: string) => !!lstat(f)?.isFile();
const isDir = (f: string) => !!lstat(f)?.isDirectory();
const readText = (f: string, max = 512 * 1024): string | null => {
  try {
    const st = lstat(f);
    return st?.isFile() && st.size <= max ? fs.readFileSync(f, 'utf8') : null;
  } catch {
    return null;
  }
};

/** A real PNG (signature checked, not a symlink), whenever it was written. */
function pngOk(f: string): boolean {
  const st = lstat(f);
  if (!st?.isFile() || st.size <= PNG_MAGIC.length) return false;
  try {
    const fd = fs.openSync(f, 'r');
    try {
      const b = Buffer.alloc(PNG_MAGIC.length);
      fs.readSync(fd, b, 0, b.length, 0);
      return b.equals(PNG_MAGIC);
    } finally {
      fs.closeSync(fd);
    }
  } catch {
    return false;
  }
}

/** A brand.json the pipeline accepts (a JSON object with a name), whenever it was written. */
function brandJsonOk(f: string): boolean {
  try {
    const j = JSON.parse(readText(f) ?? '') as { name?: unknown };
    return typeof j?.name === 'string' && j.name.trim() !== '';
  } catch {
    return false;
  }
}

const slotDir = (root: string, n: number) => path.join(root, BRAND_DIR, `option-${n}`);
const slotComplete = (root: string, n: number) => brandJsonOk(path.join(slotDir(root, n), 'brand.json')) && pngOk(path.join(slotDir(root, n), 'logo.png'));

/** `design/brand/` files (two levels deep), idea-relative, sorted and capped: what the stuck text says it found. */
export function brandFound(root: string, limit = 20): string[] {
  const out: string[] = [];
  const walk = (rel: string, depth: number) => {
    let names: string[] = [];
    try {
      names = fs.readdirSync(path.join(root, rel)).sort();
    } catch {
      return;
    }
    for (const name of names) {
      const r = `${rel}/${name}`;
      const st = lstat(path.join(root, r));
      if (st?.isDirectory()) {
        if (depth < 2) walk(r, depth + 1);
      } else if (st?.isFile()) out.push(r);
    }
  };
  walk(BRAND_DIR, 1);
  return out.slice(0, limit);
}

/** The newest mtime (ms) of any file under `design/brand/`, 0 when none. */
export function brandNewest(root: string): number {
  let newest = 0;
  const walk = (dir: string, depth: number) => {
    let names: string[] = [];
    try {
      names = fs.readdirSync(dir);
    } catch {
      return;
    }
    for (const name of names) {
      const st = lstat(path.join(dir, name));
      if (st?.isDirectory() && depth < 3) walk(path.join(dir, name), depth + 1);
      else if (st?.isFile()) newest = Math.max(newest, st.mtimeMs);
    }
  };
  walk(path.join(root, BRAND_DIR), 1);
  return newest;
}

/** Render an SVG to a 1024px-wide PNG on white, or null when it is too big, not SVG or resvg throws. */
export function renderSvg(file: string): Buffer | null {
  try {
    const st = lstat(file);
    if (!st?.isFile() || st.size > MAX_SVG_BYTES) return null;
    const svg = fs.readFileSync(file);
    const png = new Resvg(svg, { fitTo: { mode: 'width', value: 1024 }, background: '#FFFFFF', font: { loadSystemFonts: true } }).render().asPng();
    return png.length > PNG_MAGIC.length ? Buffer.from(png) : null;
  } catch {
    return null;
  }
}

const hex6 = (h: string): string | null => {
  const m = /^#([0-9a-f]{3}|[0-9a-f]{6})$/i.exec(h.trim());
  if (!m) return null;
  const v = m[1]!;
  return `#${(v.length === 3 ? [...v].map((c) => c + c).join('') : v).toUpperCase()}`;
};
const title = (s: string) =>
  s
    .replace(/\.[a-z0-9]+$/i, '')
    .replace(/^\d+[-_. ]*/, '')
    .replace(/[-_]+/g, ' ')
    .trim()
    .replace(/\b[a-z]/g, (c) => c.toUpperCase());

type Color = { name: string; hex: string };

/** Colours in a JSON value: `{key: "#hex"}`, `{key: {value|$value: "#hex"}}`, arrays of `{name, hex}`; defensively, any shape. */
function jsonColors(v: unknown, key = '', out: Color[] = [], depth = 0): Color[] {
  if (depth > 6 || out.length > 40) return out;
  if (typeof v === 'string') {
    const h = hex6(v);
    if (h) out.push({ name: key || h, hex: h });
  } else if (Array.isArray(v)) v.forEach((x, i) => jsonColors(x, key || String(i), out, depth + 1));
  else if (v && typeof v === 'object') {
    const o = v as Record<string, unknown>;
    const direct = [o.hex, o.value, o.$value].find((x) => typeof x === 'string' && hex6(x));
    if (direct) out.push({ name: (typeof o.name === 'string' ? o.name : key) || (direct as string), hex: hex6(direct as string)! });
    else for (const [k, x] of Object.entries(o)) jsonColors(x, k, out, depth + 1);
  }
  return out;
}
/** `--name: #hex` custom properties in CSS. */
function cssColors(text: string): Color[] {
  return [...text.matchAll(/--([\w-]+)\s*:\s*(#[0-9a-f]{3,6})\b/gi)].flatMap((m) => {
    const h = hex6(m[2]!);
    return h ? [{ name: m[1]!, hex: h }] : [];
  });
}
/** `fill` / `stroke` colours in an SVG, in order of first use. */
function svgColors(text: string): Color[] {
  return [...text.matchAll(/(?:fill|stroke|stop-color)\s*[=:]\s*["']?(#[0-9a-f]{3,6})\b/gi)].flatMap((m) => {
    const h = hex6(m[1]!);
    return h ? [{ name: h, hex: h }] : [];
  });
}
function palette(...sources: (Color[] | null)[]): Color[] {
  for (const s of sources) {
    const seen = new Set<string>();
    const uniq = (s ?? []).filter((c) => !seen.has(c.hex) && !!seen.add(c.hex));
    if (uniq.length) return uniq.slice(0, 5).map((c) => ({ name: c.name.slice(0, 40), hex: c.hex }));
  }
  return [
    { name: 'Ink', hex: '#111111' },
    { name: 'Paper', hex: '#F5F5F5' },
  ];
}
function tokenColors(dir: string): Color[] | null {
  const j = readText(path.join(dir, 'tokens.json'));
  let out: Color[] = [];
  if (j) {
    try {
      out = jsonColors(JSON.parse(j));
    } catch {
      /* not JSON: fall through to the CSS */
    }
  }
  if (!out.length) out = cssColors(readText(path.join(dir, 'tokens.css')) ?? '');
  return out.length ? out : null;
}
/** The first prose line of a Markdown file (a blockquote's `>` stripped), skipping headings and fences. */
function firstLine(f: string): string {
  const t = readText(f);
  if (!t) return '';
  for (const raw of t.split('\n')) {
    const l = raw.replace(/^\s*>\s?/, '').replace(/[*_`]/g, '').trim();
    if (l && !l.startsWith('#') && !l.startsWith('---') && !l.startsWith('|') && !l.startsWith('```') && !l.startsWith('<')) return l.slice(0, 200);
  }
  return '';
}

interface Candidate {
  /** Folder name or SVG basename: the option's name is made from it. */
  label: string;
  /** Idea-relative source folder (numbered folder / the slot itself), or null for a loose SVG. */
  dir: string | null;
  svg: string | null;
  png: string | null;
}

/** The SVG a folder's mark is: `mark.svg`, `logo.svg`, else the first one that is not a variant. */
function pickSvg(dir: string): string | null {
  let names: string[] = [];
  try {
    names = fs.readdirSync(dir).filter((n) => /\.svg$/i.test(n) && isFile(path.join(dir, n))).sort();
  } catch {
    return null;
  }
  const best = ['mark.svg', 'logo.svg'].find((n) => names.includes(n)) ?? names.find((n) => !VARIANT.test(n)) ?? names[0];
  return best ? path.join(dir, best) : null;
}

/** `alt` / `title` of each SVG `<img>` (or `data` of an `<object>`) in `logo-options.html`, by the SVG's basename. */
function htmlNames(root: string): Map<string, string> {
  const out = new Map<string, string>();
  const html = readText(path.join(root, BRAND_DIR, 'logo-options.html')) ?? readText(path.join(root, BRAND_DIR, 'options.html'));
  if (!html) return out;
  for (const m of html.matchAll(/<(?:img|object|embed)\b[^>]*>/gi)) {
    const tag = m[0];
    const src = /\b(?:src|data)\s*=\s*["']([^"']+\.svg)["']/i.exec(tag)?.[1];
    const alt = /\b(?:alt|title|aria-label)\s*=\s*["']([^"']{1,80})["']/i.exec(tag)?.[1];
    // An alt that is just the file name says nothing: the name comes from the file name then.
    if (src && alt && !/\.svg$/i.test(alt.trim())) out.set(path.basename(src), alt.trim());
  }
  return out;
}

function candidates(root: string): Candidate[] {
  const base = path.join(root, BRAND_DIR);
  let names: string[] = [];
  try {
    names = fs.readdirSync(base).sort();
  } catch {
    return [];
  }
  const folders = names
    .filter((n) => /^\d{1,3}[-_. ]?.+/.test(n) && !/^option-/i.test(n) && isDir(path.join(base, n)))
    .sort((a, b) => parseInt(a, 10) - parseInt(b, 10) || a.localeCompare(b))
    .map((n): Candidate => {
      const dir = path.join(base, n);
      return { label: title(n), dir, svg: pickSvg(dir), png: pngOk(path.join(dir, 'logo.png')) ? path.join(dir, 'logo.png') : null };
    })
    .filter((c) => c.svg || c.png);
  const hint = htmlNames(root);
  const loose = names.filter((n) => /\.svg$/i.test(n) && isFile(path.join(base, n)));
  const looseSorted = [...loose.filter((n) => !VARIANT.test(n)), ...loose.filter((n) => VARIANT.test(n))].map((n): Candidate => ({ label: hint.get(n) ?? title(n), dir: null, svg: path.join(base, n), png: null }));
  return [...folders, ...looseSorted];
}

const rel = (root: string, f: string) => path.relative(root, f).split(path.sep).join('/');
const copyIfMissing = (from: string | null, to: string) => {
  if (from && isFile(from) && !lstat(to)) fs.copyFileSync(from, to);
};

export interface NormalizeResult {
  /** The option slots written or completed by this run. */
  options: number[];
  /** Slots that had a source but no PNG could be made (render failed). */
  failed: number[];
  /** What it left under `design/brand/` (the stuck text). */
  found: string[];
}

/**
 * Complete every option slot it can from what is under `design/brand/`. Never overwrites a valid file, never deletes.
 * Returns what it made; call `brandDone` (pipeline.ts) afterwards for the count the pipeline accepts.
 */
export function normalizeBrand(root: string): NormalizeResult {
  const made: number[] = [];
  const failed: number[] = [];
  const brandDir = path.join(root, BRAND_DIR);
  const missing = Array.from({ length: BRAND_OPTIONS }, (_, i) => i + 1).filter((n) => !slotComplete(root, n));
  if (isDir(brandDir) && missing.length) {
    const systemTagline = firstLine(path.join(brandDir, 'DESIGN.md'));
    const systemColors = tokenColors(brandDir);
    // 1. A slot with its own material first (an `option-N/` with an SVG but no PNG, or a PNG without brand.json).
    const queue = candidates(root);
    for (const n of [...missing]) {
      const dir = slotDir(root, n);
      if (!isDir(dir)) continue;
      const svg = pickSvg(dir);
      const png = pngOk(path.join(dir, 'logo.png')) ? path.join(dir, 'logo.png') : null;
      if (svg || png) {
        if (build(root, n, { label: `Option ${n}`, dir, svg, png }, systemTagline, systemColors)) made.push(n);
        else failed.push(n);
        missing.splice(missing.indexOf(n), 1);
      }
    }
    // 2. The rest, from numbered folders and then loose SVGs, in order, into the lowest free slots.
    for (const n of missing) {
      const c = queue.shift();
      if (!c) break;
      if (build(root, n, c, systemTagline, systemColors)) made.push(n);
      else failed.push(n);
    }
  }
  return { options: made.sort(), failed: failed.sort(), found: brandFound(root) };
}

/** Fill one slot from a candidate; false when no PNG could be made. brand.json is written last. */
function build(root: string, n: number, c: Candidate, systemTagline: string, systemColors: Color[] | null): boolean {
  const dir = slotDir(root, n);
  fs.mkdirSync(dir, { recursive: true });
  const logo = path.join(dir, 'logo.png');
  if (!pngOk(logo)) {
    if (c.png) fs.copyFileSync(c.png, logo);
    else if (c.svg) {
      const png = renderSvg(c.svg);
      if (!png) return false;
      fs.writeFileSync(logo, png);
    } else return false;
  }
  // Keep the vector, the mono variant, the tokens and the folder's DESIGN.md next to the logo (copies; originals stay).
  const here = c.dir ?? path.dirname(c.svg ?? c.png ?? dir);
  const svgOut = path.join(dir, 'logo.svg');
  if (c.svg && path.resolve(c.svg) !== path.resolve(svgOut)) copyIfMissing(c.svg, svgOut);
  if (c.dir && path.resolve(c.dir) !== path.resolve(dir)) {
    copyIfMissing(path.join(c.dir, 'mono.svg'), path.join(dir, 'mono.svg'));
    copyIfMissing(path.join(c.dir, 'tokens.json'), path.join(dir, 'tokens.json'));
    copyIfMissing(path.join(c.dir, 'tokens.css'), path.join(dir, 'tokens.css'));
  }
  const ownDoc = c.dir ? path.join(c.dir, 'DESIGN.md') : null;
  const brandMd = path.join(dir, 'brand.md');
  if (!lstat(brandMd)) {
    if (ownDoc && isFile(ownDoc)) fs.copyFileSync(ownDoc, brandMd);
    else fs.writeFileSync(brandMd, `# ${c.label}\n\nNormalised by Shephrd from \`${rel(root, c.svg ?? c.png ?? here)}\`.\n`);
  }
  const jsonFile = path.join(dir, 'brand.json');
  if (!brandJsonOk(jsonFile)) {
    const svgText = c.svg ? (readText(c.svg, MAX_SVG_BYTES) ?? '') : '';
    const colors = palette(c.dir ? tokenColors(c.dir) : null, systemColors, svgColors(svgText));
    const tagline = (ownDoc && firstLine(ownDoc)) || systemTagline;
    const hasSvg = isFile(svgOut);
    // Exactly one option is marked: the first one built, unless another slot already is.
    const recommended = ![1, 2, 3].some((o) => o !== n && brandJsonRecommended(path.join(slotDir(root, o), 'brand.json')));
    fs.writeFileSync(
      jsonFile,
      `${JSON.stringify({ name: c.label.slice(0, 80), tagline, palette: colors, rationale: `Normalised from ${rel(root, c.svg ?? c.png ?? here)}.`, recommended, logo: 'logo.png', ...(hasSvg ? { svg: 'logo.svg' } : {}), normalized: true, source: rel(root, c.svg ?? c.png ?? here) }, null, 2)}\n`,
    );
  }
  return true;
}

const brandJsonRecommended = (f: string): boolean => {
  try {
    return (JSON.parse(readText(f) ?? '') as { recommended?: unknown }).recommended === true;
  } catch {
    return false;
  }
};
