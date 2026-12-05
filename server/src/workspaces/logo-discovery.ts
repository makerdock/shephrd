import { createHash } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import type { WorkspaceLogoKind } from '@shephrd/shared';

/**
 * Finding a repo's existing logo, without a model: the conventional places a project keeps its mark, ranked. The
 * headless Claude Code run in `logos.ts` adds what it finds (an odd path, a README or manifest reference), and every
 * candidate, from either source, is ranked here by the same rules:
 *
 *   1. kind: app icon › file named logo › favicon/apple-touch › README image › manifest icon › agent-only › og/social
 *   2. a full app icon before an Icon Composer layer (`X.icon/Assets/*`, the glyph without its fill)
 *   3. SVG before any raster
 *   4. square before not, then the larger raster
 *   5. shallower path, then alphabetical (stable)
 *
 * Two filters keep other projects' marks out (`foreignFolder`, `otherBrand`): a file in a folder that isn't an asset,
 * app or platform folder (a portfolio's `public/<client>/logo.png`, a vendored `agent/skills/x/assets/logo.svg`, an icon
 * set's `icons/data/icon.svg`), and a logo named after something other than this project (`microsoft-logo.svg`).
 *
 * Only files inside `root` are ever read: symlinks are not followed out of it, and every path is checked against the
 * root's real path. Nothing is written to the repo.
 */

export const LOGO_TYPES: Record<string, string> = {
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.webp': 'image/webp',
  '.gif': 'image/gif',
  '.ico': 'image/x-icon',
  '.icns': 'image/icns',
};

/** A logo file is small; anything larger is a photo, a video poster or a sprite sheet. */
export const MAX_LOGO_BYTES = 5 * 1024 * 1024;

const KIND_RANK: Record<WorkspaceLogoKind, number> = {
  'app-icon': 0,
  logo: 1,
  favicon: 2,
  readme: 3,
  manifest: 4,
  agent: 5,
  social: 6,
  github: 7,
  manual: 8,
};

/** Generated, vendored, test or tooling folders: a logo there belongs to something else. */
const SKIP_DIRS = new Set([
  'node_modules', 'vendor', 'dist', 'build', 'out', '.next', '.nuxt', '.output', 'coverage', 'pods', 'deriveddata',
  'target', 'tmp', 'temp', 'cache', 'venv', '__pycache__', 'fixtures', '__fixtures__', 'test', 'tests', '__tests__',
  '__snapshots__', 'examples', 'example', 'worktrees', 'third_party', 'third-party', 'bower_components', 'storybook-static',
]);
const MAX_DEPTH = 7;
const MAX_ENTRIES = 40_000;

export interface LogoCandidate {
  /** Repo-relative, `/`-separated. */
  rel: string;
  kind: WorkspaceLogoKind;
  ext: string;
  /** Pixel size, when the header could be read; `.icns` counts as 1024 square. */
  width: number | null;
  height: number | null;
  /** A layer of an Icon Composer `.icon` bundle: the glyph alone, ranked after a full app icon. */
  layer?: boolean;
}

const posix = (rel: string) => rel.split(path.sep).join('/');

/**
 * Folders a project keeps its own marks in. A segment that isn't one of these, a platform/catalog folder
 * (`mipmap-*`, `*.xcassets`, `*.appiconset`, `*.icon`), a name under `apps/`, `packages/`, `ios/`, `macos/`, `android/`,
 * `crates/` or `Sources/` (an app's own folder), or one of the project's names, means the file belongs to something else.
 */
const OWN_DIRS = new Set([
  'public', 'static', 'assets', 'asset', 'images', 'image', 'img', 'media', 'brand', 'branding', 'brand-kit', 'brandkit',
  'logo', 'logos', 'icons', 'icon', 'app', 'apps', 'packages', 'src', 'res', 'resources', 'www', 'web', 'site', 'docs',
  '.github', 'ios', 'android', 'macos', 'mac', 'packaging', 'main', 'build-resources', 'buildresources', 'design',
  'marketing', 'graphics', 'art', 'artwork', 'src-tauri', 'electron', 'desktop', 'mobile', 'ui', 'client', 'frontend',
  'sources', 'crates',
]);
const APP_PARENTS = new Set(['apps', 'packages', 'ios', 'macos', 'android', 'crates', 'sources']);

/** Words that describe a logo file rather than name a brand (`logo-dark@2x`, `app-icon-512`). */
const LOGO_WORDS = new Set([
  'logo', 'logos', 'logomark', 'logotype', 'wordmark', 'mark', 'brand', 'brandmark', 'icon', 'icons', 'app', 'appicon',
  'tile', 'dark', 'light', 'white', 'black', 'mono', 'monochrome', 'color', 'colour', 'full', 'small', 'large', 'square',
  'round', 'rounded', 'circle', 'transparent', 'horizontal', 'vertical', 'text', 'symbol', 'primary', 'secondary',
  'default', 'main', 'new', 'old', 'final', 'v1', 'v2', 'v3', 'mask', 'foreground', 'background', 'inverse', 'inverted',
  'path', 'layer', 'group', 'shape', 'glyph', 'vector', 'artwork',
  'wide', 'tall', 'big', 'mini', 'compact', 'short', 'long', 'sm', 'md', 'lg', 'xl', 'hd', 'retina', 'outline', 'filled',
]);

/**
 * Framework template defaults (sha256 of the file): an app that still ships one has no logo of its own yet, so it gets
 * the monogram rather than, say, Expo's. Each entry was seen byte-identical in several unrelated repos.
 */
export const TEMPLATE_DEFAULTS = new Map<string, string>([
  ['7a667804bb80a6a424a5daf18a2599c4f32237cf06fe78fc0de45dbb09e0eccf', 'create-expo-app assets/images/icon.png'],
]);

/** Lowercase name tokens of a project, for `otherBrand` and `foreignFolder` ("capacitr-app" → capacitr, app, capacitrapp). */
export function nameTokens(names: (string | null | undefined)[]): Set<string> {
  const out = new Set<string>();
  for (const name of names) {
    if (!name) continue;
    const words = name.toLowerCase().split(/[^a-z0-9]+/).filter(Boolean);
    for (const w of words) out.add(w);
    if (words.length > 1) out.add(words.join(''));
  }
  return out;
}

/** True when `rel` sits in a folder that isn't one of the project's own (see `OWN_DIRS`). */
export function foreignFolder(rel: string, project: Set<string>): boolean {
  const dirs = posix(rel).toLowerCase().split('/').slice(0, -1);
  return dirs.some((d, i) => {
    if (OWN_DIRS.has(d) || /^mipmap-|\.(xcassets|appiconset|imageset|icon|iconset)$/.test(d)) return false;
    if (i > 0 && APP_PARENTS.has(dirs[i - 1]!)) return false;
    return ![...nameTokens([d])].some((t) => project.has(t));
  });
}

/** True when a logo file is named after another brand: a word in its name that is neither a logo word nor the project's. */
export function otherBrand(rel: string, project: Set<string>): boolean {
  const base = posix(rel).toLowerCase().split('/').pop()!;
  const stem = base.slice(0, base.length - path.extname(base).length).replace(/@\d+x$/, '');
  const words = stem.split(/[^a-z0-9]+/).filter((w) => w && !/^\d+(x\d+)?$/.test(w) && !LOGO_WORDS.has(w));
  return words.some((w) => !project.has(w));
}

/** The kind a path names on its own, or null when nothing about it says "logo". */
export function classify(rel: string): WorkspaceLogoKind | null {
  const p = posix(rel).toLowerCase();
  const base = p.slice(p.lastIndexOf('/') + 1);
  const ext = path.extname(base);
  const stem = base.slice(0, base.length - ext.length);
  if (!LOGO_TYPES[ext]) return null;
  if (ext === '.icns') return 'app-icon';
  if (/\.icon\/assets\//.test(p)) return 'app-icon';
  if (/\.appiconset\//.test(p) && ext === '.png') return 'app-icon';
  if (/(^|\/)mipmap-[^/]+\/ic_launcher(_round|_foreground)?$/.test(p.slice(0, p.length - ext.length))) return 'app-icon';
  const web = /(^|\/)(public|static|app|www|web|site|docs\/public)\//.test(p);
  if (/^(og|og-image|opengraph-image|twitter-image|social|social-preview|banner)([-_.@].*)?$/.test(stem)) return 'social';
  if (/^(favicon|apple-touch-icon|apple-icon|android-chrome|mstile|safari-pinned-tab)([-_.@].*)?$/.test(stem)) return 'favicon';
  if (/^icon([-_.@]\d.*)?$/.test(stem)) return web ? 'favicon' : 'app-icon';
  if (/^(app[-_]?icon|adaptive[-_]?icon|appicon)([-_.@].*)?$/.test(stem)) return 'app-icon';
  if (/logo|logomark|brandmark/.test(stem)) return 'logo';
  // Any image in a folder that holds the project's marks (`assets/logo/shephrd-icon.svg`).
  if (/(^|\/)(logo|logos|brand|branding|brand-kit|brandkit)\//.test(p)) return 'logo';
  return null;
}

/**
 * Whether a candidate is this project's own: not in someone else's folder, and (for anything named like a logo) not
 * named after another brand. Platform icon files (`.appiconset`, mipmap, `.icns`, `.icon` layers) are judged by folder only.
 */
export function ownLogo(rel: string, kind: WorkspaceLogoKind, project: Set<string>): boolean {
  if (foreignFolder(rel, project)) return false;
  const p = posix(rel).toLowerCase();
  // Catalog icons are named by the platform (`AppIcon-1024.png`); an Icon Composer layer is named by its designer
  // (`Path.svg`, or a template's `expo-symbol 2.svg`), so layers get the brand check.
  const platform = /\.appiconset\/|(^|\/)mipmap-[^/]+\/|\.icns$/.test(p);
  return platform || kind === 'favicon' || kind === 'social' || !otherBrand(rel, project);
}

/** Width and height from a PNG, GIF, JPEG, WebP or ICO header; null for anything else (SVG, ICNS). */
export function imageSize(buf: Buffer): { width: number; height: number } | null {
  if (buf.length >= 24 && buf.readUInt32BE(0) === 0x89504e47) return { width: buf.readUInt32BE(16), height: buf.readUInt32BE(20) };
  if (buf.length >= 10 && buf.toString('ascii', 0, 3) === 'GIF') return { width: buf.readUInt16LE(6), height: buf.readUInt16LE(8) };
  if (buf.length >= 6 && buf.readUInt16LE(0) === 0 && buf.readUInt16LE(2) === 1) {
    // ICO: the largest entry in the directory (0 means 256).
    let best = 0;
    const n = buf.readUInt16LE(4);
    for (let i = 0; i < n && 6 + i * 16 + 2 <= buf.length; i++) best = Math.max(best, buf[6 + i * 16] || 256);
    return best ? { width: best, height: best } : null;
  }
  if (buf.length >= 30 && buf.toString('ascii', 0, 4) === 'RIFF' && buf.toString('ascii', 8, 12) === 'WEBP') {
    const chunk = buf.toString('ascii', 12, 16);
    if (chunk === 'VP8X') return { width: 1 + buf.readUIntLE(24, 3), height: 1 + buf.readUIntLE(27, 3) };
    if (chunk === 'VP8 ') return { width: buf.readUInt16LE(26) & 0x3fff, height: buf.readUInt16LE(28) & 0x3fff };
    if (chunk === 'VP8L') {
      const b = buf.readUInt32LE(21);
      return { width: 1 + (b & 0x3fff), height: 1 + ((b >> 14) & 0x3fff) };
    }
    return null;
  }
  if (buf.length >= 4 && buf[0] === 0xff && buf[1] === 0xd8) {
    let i = 2;
    while (i + 9 < buf.length) {
      if (buf[i] !== 0xff) return null;
      const marker = buf[i + 1]!;
      const len = buf.readUInt16BE(i + 2);
      if (marker >= 0xc0 && marker <= 0xcf && marker !== 0xc4 && marker !== 0xc8 && marker !== 0xcc) {
        return { width: buf.readUInt16BE(i + 7), height: buf.readUInt16BE(i + 5) };
      }
      i += 2 + len;
    }
  }
  return null;
}

/**
 * The PNG inside an `.icns` (macOS app icon), for when no tool can convert it: the smallest embedded PNG at least
 * `px` square, else the largest. Modern `.icns` files store their 256–1024 px images as PNG; null when there is none.
 */
export function icnsPng(buf: Buffer, px = 256): Buffer | null {
  if (buf.length < 8 || buf.toString('ascii', 0, 4) !== 'icns') return null;
  const end = Math.min(buf.length, buf.readUInt32BE(4));
  const pngs: { data: Buffer; size: number }[] = [];
  for (let i = 8; i + 8 <= end; ) {
    const len = buf.readUInt32BE(i + 4);
    if (len < 8 || i + len > end) break;
    const data = buf.subarray(i + 8, i + len);
    const size = imageSize(data);
    if (size && data.readUInt32BE(0) === 0x89504e47) pngs.push({ data, size: Math.min(size.width, size.height) });
    i += len;
  }
  if (!pngs.length) return null;
  pngs.sort((a, b) => a.size - b.size);
  return (pngs.find((p) => p.size >= px) ?? pngs.at(-1)!).data;
}

/**
 * The repository `dir` belongs to: the nearest folder at or above it holding `.git` (a folder, or a worktree's file),
 * or null when it isn't in one. A Workspace rooted in a package (`<repo>/server`) has its logo at the repo's top.
 */
export function repoTop(dir: string): string | null {
  for (let d = path.resolve(dir); ; d = path.dirname(d)) {
    if (fs.existsSync(path.join(d, '.git'))) return d;
    if (path.dirname(d) === d) return null;
  }
}

/** The real path of `rel` when it is a regular image file inside `root` (symlinks resolved), else null. */
export function insideRoot(root: string, rel: string): string | null {
  try {
    const realRoot = fs.realpathSync(root);
    const real = fs.realpathSync(path.resolve(realRoot, rel));
    if (!real.startsWith(realRoot + path.sep)) return null;
    const st = fs.statSync(real);
    if (!st.isFile() || st.size === 0 || st.size > MAX_LOGO_BYTES) return null;
    return LOGO_TYPES[path.extname(real).toLowerCase()] ? real : null;
  } catch {
    return null;
  }
}

/** A candidate for `rel` in `root`, measured, or null when it isn't an image file inside the root. */
export function candidate(root: string, rel: string, kind: WorkspaceLogoKind): LogoCandidate | null {
  const real = insideRoot(root, rel);
  if (!real) return null;
  const ext = path.extname(real).toLowerCase();
  let size: { width: number; height: number } | null = null;
  try {
    if (TEMPLATE_DEFAULTS.has(createHash('sha256').update(fs.readFileSync(real)).digest('hex'))) return null;
  } catch {
    return null;
  }
  if (ext === '.icns') size = { width: 1024, height: 1024 };
  else if (ext !== '.svg') {
    try {
      const fd = fs.openSync(real, 'r');
      const buf = Buffer.alloc(64 * 1024);
      const n = fs.readSync(fd, buf, 0, buf.length, 0);
      fs.closeSync(fd);
      size = imageSize(buf.subarray(0, n));
    } catch {
      size = null;
    }
  }
  return { rel: posix(path.relative(fs.realpathSync(root), real)), kind, ext, width: size?.width ?? null, height: size?.height ?? null };
}

const square = (c: LogoCandidate) => c.width != null && c.height != null && Math.abs(c.width - c.height) <= Math.max(c.width, c.height) * 0.05;

/** Best first, by the rules at the top of this file. */
export function rankLogos(candidates: LogoCandidate[]): LogoCandidate[] {
  const area = (c: LogoCandidate) => Math.min(c.width ?? 0, c.height ?? 0);
  return [...candidates].sort(
    (a, b) =>
      KIND_RANK[a.kind] - KIND_RANK[b.kind] ||
      Number(!!a.layer) - Number(!!b.layer) ||
      Number(b.ext === '.svg') - Number(a.ext === '.svg') ||
      Number(square(b)) - Number(square(a)) ||
      area(b) - area(a) ||
      a.rel.split('/').length - b.rel.split('/').length ||
      a.rel.localeCompare(b.rel),
  );
}

/** Images the README shows: `![alt](path)` and `<img src="path">`, local files only. Logo-ish ones only. */
function readmeImages(root: string): string[] {
  const readme = fs.readdirSync(root).find((f) => /^readme(\.md|\.markdown|\.mdx)?$/i.test(f));
  if (!readme) return [];
  let text: string;
  try {
    text = fs.readFileSync(path.join(root, readme), 'utf8').slice(0, 200_000);
  } catch {
    return [];
  }
  const out: string[] = [];
  const add = (src: string | undefined, alt = '') => {
    if (!src || /^(https?:|data:|\/\/)/i.test(src)) return;
    const clean = src.split(/[?#]/)[0]!.replace(/^\.\//, '').replace(/^\//, '');
    if (/logo|icon|mark|brand/i.test(clean) || /logo|icon|brand/i.test(alt)) out.push(clean);
  };
  for (const m of text.matchAll(/!\[([^\]]*)\]\(\s*<?([^)\s>]+)>?[^)]*\)/g)) add(m[2], m[1]);
  for (const m of text.matchAll(/<img\b[^>]*>/gi)) {
    const src = /\bsrc\s*=\s*["']([^"']+)["']/i.exec(m[0])?.[1];
    const alt = /\balt\s*=\s*["']([^"']*)["']/i.exec(m[0])?.[1];
    add(src, alt);
  }
  return out;
}

function readJson(file: string): unknown {
  try {
    return JSON.parse(fs.readFileSync(file, 'utf8'));
  } catch {
    return null;
  }
}

/** Icons declared by package.json (electron-builder), app.json (Expo), web manifests and Tauri, relative to root. */
function manifestIcons(root: string, manifests: string[]): string[] {
  const out: string[] = [];
  const str = (v: unknown) => (typeof v === 'string' && v ? v : null);
  const from = (dir: string, src: string | null) => {
    if (!src || /^(https?:|data:)/i.test(src)) return;
    // A web manifest's `/icon.png` is served from the public folder next to it.
    const abs = src.startsWith('/') ? path.join(dir, src) : path.resolve(dir, src);
    out.push(path.relative(root, abs));
  };
  const pkg = readJson(path.join(root, 'package.json')) as Record<string, any> | null;
  if (pkg) {
    from(root, str(pkg.icon));
    from(root, str(pkg.build?.icon));
    from(root, str(pkg.build?.mac?.icon));
  }
  const app = readJson(path.join(root, 'app.json')) as Record<string, any> | null;
  if (app) {
    from(root, str(app.expo?.icon) ?? str(app.icon));
    from(root, str(app.expo?.ios?.icon));
  }
  for (const rel of manifests) {
    const json = readJson(path.join(root, rel)) as Record<string, any> | null;
    const dir = path.dirname(path.join(root, rel));
    if (Array.isArray(json?.icons)) for (const icon of json.icons) from(dir, str(icon?.src));
    if (Array.isArray(json?.bundle?.icon)) for (const icon of json.bundle.icon) from(dir, str(icon));
  }
  return out;
}

/**
 * Every logo-like file in `root`, unranked. Walks at most `MAX_DEPTH` levels and `MAX_ENTRIES` entries, skipping dot
 * folders (except `.github`), generated and test folders, and never following a symlinked folder.
 */
export function scanLogos(root: string, names: (string | null | undefined)[] = []): LogoCandidate[] {
  if (!fs.statSync(root, { throwIfNoEntry: false })?.isDirectory()) return [];
  const project = projectTokens(root, names);
  const found = new Map<string, LogoCandidate>();
  const add = (rel: string, kind: WorkspaceLogoKind | null, layer = false) => {
    if (!kind || !ownLogo(rel, kind, project)) return;
    const c = candidate(root, rel, kind);
    if (c && layer) c.layer = true;
    if (!c) return;
    const prev = found.get(c.rel);
    if (!prev || KIND_RANK[kind] < KIND_RANK[prev.kind]) found.set(c.rel, c);
  };
  const manifests: string[] = [];
  let seen = 0;
  const queue: { dir: string; depth: number }[] = [{ dir: '', depth: 0 }];
  while (queue.length && seen < MAX_ENTRIES) {
    const { dir, depth } = queue.shift()!;
    let entries: fs.Dirent[];
    try {
      entries = fs.readdirSync(path.join(root, dir), { withFileTypes: true });
    } catch {
      continue;
    }
    for (const e of entries) {
      if (++seen > MAX_ENTRIES) break;
      const rel = dir ? `${dir}/${e.name}` : e.name;
      if (e.isDirectory()) {
        const lower = e.name.toLowerCase();
        // An Icon Composer bundle: its layers are the app icon's artwork (the fill is drawn by the system).
        if (lower.endsWith('.icon')) {
          for (const layer of iconLayers(path.join(root, rel))) add(`${rel}/Assets/${layer}`, 'app-icon', true);
          continue;
        }
        if ((e.name.startsWith('.') && lower !== '.github') || SKIP_DIRS.has(lower)) continue;
        if (depth + 1 < MAX_DEPTH) queue.push({ dir: rel, depth: depth + 1 });
      } else if (e.isFile()) {
        const lower = e.name.toLowerCase();
        if (/^(manifest\.json|site\.webmanifest|manifest\.webmanifest|tauri\.conf\.json)$/.test(lower)) manifests.push(rel);
        add(rel, classify(rel));
      }
    }
  }
  for (const rel of readmeImages(root)) add(rel, classify(rel) ?? 'readme');
  for (const rel of manifestIcons(root, manifests)) add(rel, classify(rel) === 'app-icon' ? 'app-icon' : 'manifest');
  return [...found.values()];
}

/** Image names of an Icon Composer `.icon` bundle's layers, from its `icon.json`. */
function iconLayers(dir: string): string[] {
  const json = readJson(path.join(dir, 'icon.json')) as { groups?: { layers?: { 'image-name'?: unknown }[] }[] } | null;
  const names = (json?.groups ?? []).flatMap((g) => (g.layers ?? []).map((l) => l['image-name']));
  return names.filter((n): n is string => typeof n === 'string' && !n.includes('/') && !n.startsWith('.'));
}

/**
 * The project's names: the repo folder, package.json and app.json names, app folders under `ios/`/`macos/`/
 * `apps/*\/ios/` (an Xcode project is named after its app), plus any `names` the caller knows (the Workspace's label
 * and profile name).
 */
export function projectTokens(root: string, names: (string | null | undefined)[] = []): Set<string> {
  const all: (string | null | undefined)[] = [path.basename(root), ...names];
  const pkg = readJson(path.join(root, 'package.json')) as { name?: unknown; productName?: unknown } | null;
  if (typeof pkg?.name === 'string') all.push(pkg.name.replace(/^@[^/]+\//, ''));
  if (typeof pkg?.productName === 'string') all.push(pkg.productName);
  const app = readJson(path.join(root, 'app.json')) as { expo?: { name?: unknown }; name?: unknown } | null;
  for (const n of [app?.expo?.name, app?.name]) if (typeof n === 'string') all.push(n);
  const subdirs = (dir: string) => {
    try {
      return fs.readdirSync(path.join(root, dir), { withFileTypes: true }).filter((e) => e.isDirectory()).map((e) => e.name);
    } catch {
      return [];
    }
  };
  for (const dir of ['ios', 'macos', ...subdirs('apps').map((a) => `apps/${a}/ios`)]) all.push(...subdirs(dir));
  return nameTokens(all);
}

/**
 * The ranked logos of `root`: the scan plus any paths the agent named (kind `agent` unless the path says more). The
 * agent's paths pass the same own-logo filters as the scan's.
 */
export function discoverLogos(root: string, agentPaths: string[] = [], names: (string | null | undefined)[] = []): LogoCandidate[] {
  const project = projectTokens(root, names);
  const all = new Map(scanLogos(root, names).map((c) => [c.rel, c]));
  for (const p of agentPaths) {
    const rel = path.isAbsolute(p) ? path.relative(root, p) : p;
    const kind = classify(rel) ?? 'agent';
    if (!ownLogo(rel, kind, project)) continue;
    const c = candidate(root, rel, kind);
    if (c && !all.has(c.rel)) all.set(c.rel, c);
  }
  return rankLogos([...all.values()]);
}
