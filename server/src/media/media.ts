import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import express from 'express';
import type { Artifact, AttentionMedia } from '@shephrd/shared';
import { config } from '../config.ts';

/**
 * QA media: the screenshots and recordings shown on "Needs you" cards (`AttentionItem.media`) and inline in chat.
 *
 * - `GET /media?path=<absolute or ~/ path>` serves one local image or video, and only when its real path (symlinks
 *   resolved) is a regular file with an image/video extension under the data dir (Session worktrees live there,
 *   `<dataDir>/worktrees`) or a `/tmp/claude-*` scratch dir, or an image (never a video) under one of `IMAGE_ROOTS`
 *   (Session worktrees and the screenshot folders Sessions link). Anything else is a 404, so the route can't read
 *   arbitrary files. It is behind `guard.ts` like every API route, and on the phone's LAN allowlist (read-only,
 *   token-gated).
 * - `importMedia`: a `report_to_workspace` `media` path in the agent's own checkout is copied into
 *   `<dataDir>/media/<hash>.<ext>`, so it is servable and outlives the worktree. `storeMediaFile` makes that copy; chat
 *   images use it too (chat-media.ts).
 * - `prBodyMedia`: the images and videos linked in a PR body (GitHub hosts only, so no badges or tracking pixels), with
 *   repo paths (`docs/screens/x.png`) as raw.githubusercontent URLs at the PR's merge or head commit. A private repo's
 *   copies are fetched with the user's GitHub login and stored by github-media.ts.
 * - `artifactMedia`: the image files inside an artifact, served by the artifact route.
 */

export const MEDIA_TYPES: Record<string, { kind: 'image' | 'video'; type: string }> = {
  '.png': { kind: 'image', type: 'image/png' },
  '.jpg': { kind: 'image', type: 'image/jpeg' },
  '.jpeg': { kind: 'image', type: 'image/jpeg' },
  '.gif': { kind: 'image', type: 'image/gif' },
  '.webp': { kind: 'image', type: 'image/webp' },
  '.heic': { kind: 'image', type: 'image/heic' },
  '.mp4': { kind: 'video', type: 'video/mp4' },
  '.m4v': { kind: 'video', type: 'video/x-m4v' },
  '.mov': { kind: 'video', type: 'video/quicktime' },
  '.webm': { kind: 'video', type: 'video/webm' },
};

/** Largest file served or imported. */
export const MAX_MEDIA_BYTES = 200 * 1024 * 1024;
/** At most this many media on one card. */
export const MAX_CARD_MEDIA = 12;

export const mediaKind = (p: string): 'image' | 'video' | null => MEDIA_TYPES[path.extname(p.split(/[?#]/)[0]!).toLowerCase()]?.kind ?? null;

const isInside = (p: string, root: string) => p === root || p.startsWith(root.endsWith(path.sep) ? root : root + path.sep);
const SCRATCH = /^\/(?:private\/)?tmp\/claude-[^/]+\//;

/** `~/x` → the home dir; anything not absolute after that is refused. */
export function expandPath(raw: string, home = os.homedir()): string | null {
  const p = raw.trim();
  if (p === '~' || p.startsWith('~/')) return path.join(home, p.slice(1));
  return path.isAbsolute(p) ? path.normalize(p) : null;
}

/**
 * Folders outside the data dir whose images (not videos) may be served: Session worktrees (herdr's, and Shephrd's own
 * when `SHEPHRD_DATA_DIR` moves the data dir away from `~/.shephrd`) and the screenshot folders Sessions link in reports
 * and PR bodies (`~/Downloads`, CleanShot's media folder).
 */
export const imageRoots = (home = os.homedir()): string[] => [
  path.join(home, '.shephrd', 'worktrees'),
  path.join(home, '.herdr', 'worktrees'),
  path.join(home, 'Downloads'),
  path.join(home, 'Library', 'Application Support', 'CleanShot', 'media'),
];

/**
 * Folders a media file may be *copied* from into the store (`importMedia`): the same places a chat image may come
 * from — the home folder, /tmp and the per-user temp dir (CleanShot's unsaved captures land there) — plus the
 * screenshot roots. Serving in place (`servablePath`) stays stricter; these files each get their own stored copy.
 */
export const mediaCopyRoots = (home = os.homedir()): string[] => {
  const tmp = realOrNull(os.tmpdir());
  return [home, '/tmp', '/private/tmp', ...(tmp ? [tmp] : []), ...imageRoots(home)];
};

const realOrNull = (p: string) => {
  try {
    return fs.realpathSync(p);
  } catch {
    return null;
  }
};

/** The real path of a local media file the route may serve, or null (not media, not a file, or outside the roots). */
export function servablePath(raw: string, dataDir = config.dataDir, roots = imageRoots()): string | null {
  if (!raw || raw.includes('\0')) return null;
  const abs = expandPath(raw);
  if (!abs || !MEDIA_TYPES[path.extname(abs).toLowerCase()]) return null;
  let real: string;
  try {
    real = fs.realpathSync(abs);
    const st = fs.statSync(real);
    if (!st.isFile() || st.size > MAX_MEDIA_BYTES) return null;
  } catch {
    return null;
  }
  if (!MEDIA_TYPES[path.extname(real).toLowerCase()]) return null;
  let data: string;
  try {
    data = fs.realpathSync(dataDir);
  } catch {
    data = path.resolve(dataDir);
  }
  if (isInside(real, data) || SCRATCH.test(real)) return real;
  // Both sides are real paths, so a symlink inside a root that leads out of it is refused.
  if (mediaKind(real) !== 'image') return null;
  return roots.some((r) => {
    const root = realOrNull(r);
    return !!root && isInside(real, root);
  })
    ? real
    : null;
}

/** The same-origin URL a local file is served at. */
export const mediaUrl = (abs: string) => `/api/media?path=${encodeURIComponent(abs)}`;

export class MediaError extends Error {}

/**
 * A `report_to_workspace` `media` path, copied into `<dataDir>/media/` when it is inside one of `roots` (the agent's
 * checkout), already servable, or under `mediaCopyRoots` (home, /tmp, the screenshot folders — where a CleanShot
 * capture the agent attached can live). Returns its URL.
 */
export function importMedia(raw: string, cwd: string | undefined, roots: string[], dataDir = config.dataDir): string {
  const expanded = expandPath(raw) ?? (cwd && path.isAbsolute(cwd) ? path.resolve(cwd, raw) : null);
  if (!expanded) throw new MediaError(`${raw}: give an absolute path`);
  if (!MEDIA_TYPES[path.extname(expanded).toLowerCase()]) throw new MediaError(`${raw}: not an image or video (${Object.keys(MEDIA_TYPES).join(' ')})`);
  let real: string;
  try {
    real = fs.realpathSync(expanded);
  } catch {
    throw new MediaError(`${raw}: no such file`);
  }
  const st = fs.statSync(real);
  if (!st.isFile()) throw new MediaError(`${raw}: not a file`);
  if (st.size > MAX_MEDIA_BYTES) throw new MediaError(`${raw}: over ${MAX_MEDIA_BYTES / 1048576} MB`);
  const realRoots = roots.flatMap((r) => {
    try {
      return [fs.realpathSync(r)];
    } catch {
      return [];
    }
  });
  const copyRoots = mediaCopyRoots().flatMap((r) => realOrNull(r) ?? []);
  if (!realRoots.some((r) => isInside(real, r)) && !servablePath(real, dataDir) && !copyRoots.some((r) => isInside(real, r))) throw new MediaError(`${raw}: outside your checkout`);
  return mediaUrl(storeMediaFile(real, dataDir));
}

/**
 * Copies a (checked) real file into the content-addressed store, `<dataDir>/media/<sha256 prefix>.<ext>`, once, and
 * returns the stored path. The same bytes always land at the same path, so storing again is a no-op.
 */
export function storeMediaFile(real: string, dataDir = config.dataDir, bytes: Buffer = fs.readFileSync(real)): string {
  const hash = crypto.createHash('sha256').update(bytes).digest('hex').slice(0, 24);
  const dir = path.join(dataDir, 'media');
  fs.mkdirSync(dir, { recursive: true });
  const dest = path.join(dir, `${hash}${path.extname(real).toLowerCase()}`);
  if (!fs.existsSync(dest)) {
    // Write to a temp name and rename, so a reader never sees half a file.
    const tmp = `${dest}.${process.pid}.tmp`;
    fs.writeFileSync(tmp, bytes);
    fs.renameSync(tmp, dest);
  }
  return dest;
}

const num = (v: unknown) => (typeof v === 'number' && Number.isFinite(v) && v > 0 ? Math.round(v) : null);
const str = (v: unknown, max: number) => (typeof v === 'string' && v.trim() ? v.trim().slice(0, max) : null);

/**
 * A `media` list from a report body. Bad entries are skipped with a reason (a cloud box's path doesn't exist here, say)
 * rather than failing the whole report.
 */
export function readMedia(v: unknown, cwd: string | undefined, roots: string[], dataDir = config.dataDir): { media: AttentionMedia[]; skipped: string[] } {
  const media: AttentionMedia[] = [];
  const skipped: string[] = [];
  if (!Array.isArray(v)) return { media, skipped };
  for (const x of v.slice(0, 20)) {
    const o = (x && typeof x === 'object' ? x : typeof x === 'string' ? { path: x } : {}) as Record<string, unknown>;
    const url = str(o.url, 2000);
    const p = str(o.path, 1000);
    const unsaved = str(o.unsaved, 200);
    try {
      let src: string;
      if (unsaved && !url) {
        // A cloud box's file the Mac couldn't pull at report time (cloud/calls.ts `reportFromBox`): a placeholder tile that says
        // so. Its URL names no file the server can serve, so the apps draw the "not kept" line with this name.
        const name = (str(o.name, 200) ?? 'image').replace(/[/\\]/g, '_');
        media.push({
          kind: o.kind === 'video' ? 'video' : 'image',
          url: `/api/media?path=${encodeURIComponent(`unsaved/${crypto.createHash('sha256').update(`${name}${unsaved}${media.length}`).digest('hex').slice(0, 8)}/${name}`)}`,
          caption: str(o.caption, 300),
          source: 'report',
          unavailable: `Image not kept: ${unsaved}`,
        });
        continue;
      }
      if (url) {
        if (!/^https:\/\//i.test(url)) throw new MediaError(`${url}: only https URLs`);
        src = url;
      } else if (p) {
        src = importMedia(p, cwd, roots, dataDir);
      } else throw new MediaError('give a path or a url');
      const kind = o.kind === 'image' || o.kind === 'video' ? o.kind : (mediaKind(url ?? p!) ?? 'image');
      media.push({ kind, url: src, caption: str(o.caption, 300), width: num(o.width), height: num(o.height), source: 'report' });
    } catch (err) {
      skipped.push((err as Error).message);
    }
  }
  return { media, skipped };
}

/** Lists joined in order, deduped by URL, at most `max`. */
export function mergeMedia(lists: (readonly AttentionMedia[] | null | undefined)[], max = MAX_CARD_MEDIA): AttentionMedia[] {
  const out: AttentionMedia[] = [];
  const seen = new Set<string>();
  for (const list of lists) {
    for (const m of list ?? []) {
      if (seen.has(m.url) || out.length >= max) continue;
      seen.add(m.url);
      out.push(m);
    }
  }
  return out;
}

// ---- PR bodies ------------------------------------------------------------------------------

const GITHUB_HOSTS = /^https:\/\/(?:github\.com|raw\.githubusercontent\.com|(?:[\w-]+\.)?githubusercontent\.com)\//i;
const ATTACHMENT = /^https:\/\/github\.com\/user-attachments\/assets\/[\w-]+$/i;

/** A repo file's raw.githubusercontent URL at `ref`, each path segment encoded. */
export const rawUrl = (repo: string, ref: string, repoPath: string) =>
  `https://raw.githubusercontent.com/${repo}/${ref}/${repoPath.split('/').map(encodeURIComponent).join('/')}`;

/** A `github.com/<repo>/blob|raw/<ref>/<path>` link is a page; this is its raw file. Any other URL as it is. */
export const githubRawUrl = (url: string): string =>
  url.replace(/^https:\/\/github\.com\/([^/]+\/[^/]+)\/(?:blob|raw)\/([^?#]+)(?:\?raw=true)?$/i, 'https://raw.githubusercontent.com/$1/$2');

/** The one image or video among a PR's changed `files` that has `wanted`'s file name (case-insensitive), else null. */
export function ownFile(wanted: string, files: readonly string[]): string | null {
  const name = path.posix.basename(wanted).toLowerCase();
  if (!name || !MEDIA_TYPES[path.posix.extname(name)]) return null;
  const hits = files.filter((f) => path.posix.basename(f).toLowerCase() === name);
  return hits.length === 1 ? hits[0]! : null;
}

/** A media item in a PR body, with its repo path when it was a relative link (to prefer a local copy). */
export type PrMedia = AttentionMedia & { repoPath?: string };

/**
 * The images and videos a PR body shows: `![alt](src)`, `<img src alt width height>`, `<video src>`, and a bare
 * `https://github.com/user-attachments/assets/…` line (how GitHub embeds an uploaded video). Remote sources must be on a
 * GitHub host; a relative path becomes a raw.githubusercontent URL at `ref`.
 *
 * `head` is the PR's head branch; `ref` is the commit to read repo files at (the merge commit once merged, else the head
 * commit; `head` when neither is known). A repo path, and an absolute link to a file on the head branch, are both read
 * at `ref`, so they still resolve after the branch is deleted on merge. `files` are the PR's changed paths: a repo path
 * that isn't one of them but names exactly one image of the PR by file name is read from that file (`ownFile`).
 */
export function prBodyMedia(body: string, repo: string | null, head: string | null, ref: string | null = head, files: readonly string[] = []): PrMedia[] {
  const out: PrMedia[] = [];
  const seen = new Set<string>();
  const add = (src: string, kindHint: 'image' | 'video' | null, caption: string | null, w: number | null, h: number | null) => {
    let url = src.trim().replace(/^<|>$/g, '');
    let repoPath: string | undefined;
    if (!/^https?:\/\//i.test(url)) {
      if (!repo || !ref || url.startsWith('/') || url.includes('..') || /^[a-z]+:/i.test(url)) return;
      repoPath = url.replace(/^\.\//, '').split(/[?#]/)[0]!;
      url = rawUrl(repo, ref, repoPath);
    }
    if (!GITHUB_HOSTS.test(url)) return;
    // A `github.com/<repo>/blob/<ref>/<path>` link is a page; its raw file is on raw.githubusercontent.com.
    url = githubRawUrl(url);
    // An absolute link to a file on this PR's own head branch is a repo path too, so the card can show the Session's
    // worktree copy: a private repo's raw URL is a 404 without a token.
    // It is read at `ref` too, so the link survives the branch being deleted on merge.
    if (!repoPath && repo) {
      for (const at of new Set([head, ref])) {
        if (!at) continue;
        const own = `https://raw.githubusercontent.com/${repo}/${at}/`;
        if (!url.toLowerCase().startsWith(own.toLowerCase())) continue;
        let rel: string | null = null;
        try {
          rel = decodeURIComponent(url.slice(own.length).split(/[?#]/)[0]!);
        } catch {
          rel = null;
        }
        if (rel && !rel.startsWith('/') && !rel.split('/').includes('..')) {
          repoPath = rel;
          if (ref) url = rawUrl(repo, ref, rel);
        }
        break;
      }
    }
    // A repo path that isn't a file of the PR (`$R/shot.png`: a shell variable a quoted heredoc never expanded, `./out/…`,
    // a folder the Session later moved the shots out of) is the PR's own file of that name, when exactly one is.
    if (repoPath && repo && ref && files.length && !files.includes(repoPath)) {
      const own = ownFile(repoPath, files);
      if (own) {
        repoPath = own;
        url = rawUrl(repo, ref, own);
      }
    }
    const kind = mediaKind(url) ?? kindHint ?? (ATTACHMENT.test(url) ? 'video' : null);
    if (!kind || seen.has(url)) return;
    seen.add(url);
    out.push({ kind, url, caption, width: w, height: h, source: 'pr', ...(repoPath ? { repoPath } : {}) });
  };
  const text = body.replace(/<!--[\s\S]*?-->/g, '');
  for (const m of text.matchAll(/!\[([^\]]*)\]\(\s*(<[^>]+>|[^)\s]+)(?:\s+"[^"]*")?\s*\)/g)) add(m[2]!, 'image', m[1]!.trim() || null, null, null);
  for (const m of text.matchAll(/<(img|video|source)\b([^>]*)>/gi)) {
    const attrs = m[2]!;
    const attr = (n: string) => new RegExp(`\\b${n}\\s*=\\s*["']([^"']+)["']`, 'i').exec(attrs)?.[1] ?? null;
    const src = attr('src');
    if (!src) continue;
    add(src, m[1]!.toLowerCase() === 'img' ? 'image' : 'video', attr('alt') ?? attr('title'), num(Number(attr('width'))), num(Number(attr('height'))));
  }
  for (const m of text.matchAll(/^\s*(https:\/\/github\.com\/user-attachments\/assets\/[\w-]+)\s*$/gim)) add(m[1]!, 'video', null, null, null);
  return out.slice(0, MAX_CARD_MEDIA);
}

// ---- Artifacts ------------------------------------------------------------------------------

/** The images and videos inside an artifact's folder (not its page), served by `/api/artifacts/<id>/<file>`. */
export function artifactMedia(a: Pick<Artifact, 'id' | 'title'>, dir: string, max = MAX_CARD_MEDIA): AttentionMedia[] {
  const out: AttentionMedia[] = [];
  const visit = (sub: string, depth: number) => {
    let entries: fs.Dirent[];
    try {
      entries = fs.readdirSync(path.join(dir, sub), { withFileTypes: true });
    } catch {
      return;
    }
    for (const e of entries.sort((x, y) => x.name.localeCompare(y.name))) {
      if (out.length >= max || e.name.startsWith('.')) continue;
      const rel = sub ? `${sub}/${e.name}` : e.name;
      if (e.isDirectory() && depth < 3) visit(rel, depth + 1);
      else if (e.isFile()) {
        const kind = mediaKind(e.name);
        if (kind) out.push({ kind, url: `/api/artifacts/${a.id}/${rel.split('/').map(encodeURIComponent).join('/')}`, caption: e.name, source: 'artifact' });
      }
    }
  };
  visit('', 0);
  return out;
}

// ---- The route ------------------------------------------------------------------------------

/** `GET /media?path=`: one local image or video (see the top of this file). Range requests work (video seeking). */
export function mediaRouter() {
  const r = express.Router();
  r.get('/media', (req, res) => {
    const raw = typeof req.query.path === 'string' ? req.query.path : '';
    const real = servablePath(raw);
    if (!real) return void res.status(404).json({ error: 'no such media' });
    res.sendFile(real, {
      headers: {
        'Content-Type': MEDIA_TYPES[path.extname(real).toLowerCase()]!.type,
        'Content-Security-Policy': "default-src 'none'; sandbox",
        'X-Content-Type-Options': 'nosniff',
        'Cache-Control': 'private, max-age=300',
      },
      dotfiles: 'allow',
    });
  });
  return r;
}
