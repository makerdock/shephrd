import fs from 'node:fs';
import fsp from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import readline from 'node:readline';
import type { AttentionMedia, ChatMessage } from '@shephrd/shared';
import { config } from '../config.ts';
import { db } from '../store/db.ts';
import { expandPath, MAX_MEDIA_BYTES, mediaKind, mediaUrl, servablePath, storeMediaFile, type PrMedia } from './media.ts';

/**
 * Chat images that outlive their files.
 *
 * Agents show a screenshot in chat as a markdown image of a local path, `![Before](/tmp/claude-502/…/before.png)`. Those
 * paths are ephemeral: Session scratchpads and worktrees are deleted when the Session closes, and macOS cleans /tmp. The
 * transcript keeps only the path, so the image used to vanish from the chat with the file.
 *
 * - `persistChatImages(text)`: every markdown image of a local image file in the text (outside code) is copied into the
 *   content-addressed media store (`storeMediaFile`, `<dataDir>/media/<hash>.<ext>`) the first time it is seen, and its
 *   source becomes the stored copy's `/api/media?path=<stored>&from=<original>` URL. `from` keeps the original path (the
 *   apps caption with it); the agent's transcript file is never rewritten. Once the original is gone, the last copy
 *   stored for that path is used. A path that was never stored and is gone stays as written; the apps draw a small
 *   "no longer available" placeholder for it.
 * - `withChatMedia(msg)`: the same on a `ChatMessage`, in place. The transcript trackers call it on every message they
 *   produce (through `withRich`, and claude.ts for user turns), so the Workspace agent chat, Session chats, SSE
 *   `messages` and Needs-you cards all get the stable URL.
 * - `persistCardMedia(list)` / `cardPrMedia(m, worktree)`: the same for a "Needs you" card's images
 *   (`AttentionItem.media`). A card image that names a local file (`/api/media?path=<file>`, or a PR body image that is a
 *   file in the Session's worktree) is stored the first time a card shows it and becomes the same
 *   `/api/media?path=<stored>&from=<original>` URL, so cards and chat draw it with one component and both outlive the
 *   Session. attention.ts runs every card through it on each build, so the cards already open are stored too.
 * - `backfillChatMedia()`: once per data dir, stores the images still on disk that recent transcripts name, so a
 *   Session that closes later doesn't take them with it.
 *
 * Limits (`chatImageSource`): image types only (by extension and by the file's first bytes), at most
 * `CHAT_IMAGE_MAX_BYTES`, and only real paths under the home folder, /tmp or /private/tmp. Nothing else is copied, so
 * a chat line can't pull an arbitrary file into what the LAN serves; the LAN only ever serves the stored copies
 * (`servablePath` in media.ts, unchanged).
 */

/** Largest chat image copied into the store. */
export const CHAT_IMAGE_MAX_BYTES = 20 * 1024 * 1024;

export const CHAT_IMAGE_EXTS = new Set(['.png', '.jpg', '.jpeg', '.gif', '.webp', '.heic']);

/**
 * Where a chat image may be copied from: the home folder, /tmp and /private/tmp, and the per-user temp dir
 * (`os.tmpdir()`, where a CleanShot unsaved capture or a quick drag lands), as real paths.
 */
export const chatImageRoots = (home = os.homedir()): string[] => {
  const tmp = realOrNull(os.tmpdir());
  return [home, '/tmp', '/private/tmp', ...(tmp ? [tmp] : [])];
};

const isInside = (p: string, root: string) => p === root || p.startsWith(root.endsWith(path.sep) ? root : root + path.sep);
const realOrNull = (p: string) => {
  try {
    return fs.realpathSync(p);
  } catch {
    return null;
  }
};

/** The file really is the image its name says: PNG, JPEG, GIF, WebP or HEIC/HEIF by its first bytes. */
export function looksLikeImage(head: Buffer): boolean {
  if (head.length >= 8 && head.readUInt32BE(0) === 0x89504e47 && head.readUInt32BE(4) === 0x0d0a1a0a) return true;
  if (head.length >= 3 && head[0] === 0xff && head[1] === 0xd8 && head[2] === 0xff) return true;
  if (head.length >= 6 && /^GIF8[79]a$/.test(head.subarray(0, 6).toString('latin1'))) return true;
  if (head.length >= 12 && head.subarray(0, 4).toString('latin1') === 'RIFF' && head.subarray(8, 12).toString('latin1') === 'WEBP') return true;
  if (head.length >= 12 && head.subarray(4, 8).toString('latin1') === 'ftyp') {
    return /^(heic|heix|hevc|hevx|heim|heis|mif1|msf1|avif)$/.test(head.subarray(8, 12).toString('latin1'));
  }
  return false;
}

export type ChatImageSource = { real: string; size: number; mtime: number };

/**
 * The real path, size and mtime of a chat image that may be stored, or null: not an absolute or `~/` path, not an image
 * extension, not a regular file, over `CHAT_IMAGE_MAX_BYTES`, outside `roots`, or already in the data dir's own stores
 * (`media/`, `uploads/`), which are stable.
 */
export function chatImageSource(raw: string, opts: { dataDir?: string; roots?: string[]; home?: string } = {}): ChatImageSource | null {
  if (!raw || raw.includes('\0')) return null;
  const abs = expandPath(raw, opts.home);
  if (!abs || !CHAT_IMAGE_EXTS.has(path.extname(abs).toLowerCase())) return null;
  const real = realOrNull(abs);
  if (!real || !CHAT_IMAGE_EXTS.has(path.extname(real).toLowerCase())) return null;
  let st: fs.Stats;
  try {
    st = fs.statSync(real);
  } catch {
    return null;
  }
  if (!st.isFile() || st.size === 0 || st.size > CHAT_IMAGE_MAX_BYTES) return null;
  const roots = (opts.roots ?? chatImageRoots(opts.home)).flatMap((r) => realOrNull(r) ?? []);
  if (!roots.some((r) => isInside(real, r))) return null;
  const data = realOrNull(opts.dataDir ?? config.dataDir);
  if (data && (isInside(real, path.join(data, 'media')) || isInside(real, path.join(data, 'uploads')))) return null;
  return { real, size: st.size, mtime: Math.floor(st.mtimeMs) };
}

// ---- The index: original path → stored copy ------------------------------------------------

db.exec(`
  CREATE TABLE IF NOT EXISTS chat_media (
    src TEXT NOT NULL,
    size INTEGER NOT NULL,
    mtime INTEGER NOT NULL,
    stored TEXT NOT NULL,
    seen INTEGER NOT NULL,
    PRIMARY KEY (src, size, mtime)
  );
`);
const findVersion = db.prepare('SELECT stored FROM chat_media WHERE src = ? AND size = ? AND mtime = ?');
const findLatest = db.prepare('SELECT stored FROM chat_media WHERE src = ? ORDER BY seen DESC, rowid DESC LIMIT 1');
const upsert = db.prepare(
  'INSERT INTO chat_media (src, size, mtime, stored, seen) VALUES (?, ?, ?, ?, ?) ON CONFLICT (src, size, mtime) DO UPDATE SET stored = excluded.stored, seen = excluded.seen',
);

/** Recent answers by path, so a transcript re-read every 1.5 s (OpenCode) doesn't stat and query again and again. */
const memo = new Map<string, { at: number; stored: string | null; size: number; mtime: number }>();
const MEMO_MS = 5_000;
const MEMO_MAX = 2_000;

/** Forget the in-memory answers (tests). */
export function resetChatMediaMemo(): void {
  memo.clear();
}

/**
 * The stored copy of the image at `raw` (an absolute or `~/` path as written in chat), storing it now if it is on disk,
 * allowed, and not stored in this version yet. Null when it can't be stored and no copy was ever made.
 */
export function storeChatImage(raw: string, opts: { dataDir?: string; roots?: string[]; home?: string; now?: number } = {}): string | null {
  const now = opts.now ?? Date.now();
  const dataDir = opts.dataDir ?? config.dataDir;
  const abs = expandPath(raw, opts.home);
  if (!abs) return null;
  const hit = memo.get(abs);
  if (hit && now - hit.at < MEMO_MS && (!hit.stored || fs.existsSync(hit.stored))) return hit.stored;

  const remember = (stored: string | null, size = 0, mtime = 0) => {
    if (memo.size >= MEMO_MAX) memo.delete(memo.keys().next().value!);
    memo.set(abs, { at: now, stored, size, mtime });
    return stored;
  };
  const latest = () => {
    const row = findLatest.get(abs) as { stored: string } | undefined;
    return row && fs.existsSync(row.stored) ? row.stored : null;
  };

  const src = chatImageSource(abs, { dataDir, roots: opts.roots, home: opts.home });
  if (!src) return remember(latest());
  const known = findVersion.get(abs, src.size, src.mtime) as { stored: string } | undefined;
  if (known && fs.existsSync(known.stored)) return remember(known.stored, src.size, src.mtime);
  let bytes: Buffer;
  try {
    bytes = fs.readFileSync(src.real);
  } catch {
    return remember(latest());
  }
  if (bytes.length > CHAT_IMAGE_MAX_BYTES || !looksLikeImage(bytes.subarray(0, 16))) return remember(latest());
  let stored: string;
  try {
    stored = storeMediaFile(src.real, dataDir, bytes);
  } catch (err) {
    console.error('[shephrd] chat image not stored:', abs, (err as Error).message);
    return remember(latest());
  }
  upsert.run(abs, src.size, src.mtime, stored, now);
  return remember(stored, src.size, src.mtime);
}

/** The URL a stored chat image renders from, carrying the path the agent wrote. */
export const chatImageUrl = (stored: string, original: string) => `${mediaUrl(stored)}&from=${encodeURIComponent(original)}`;

// ---- Finding images in message text --------------------------------------------------------

/** `![alt](src)` and `![alt](<src with spaces>)`, with an optional `"title"`: the apps' `ChatMediaParser.markdownImage`. */
const MARKDOWN_IMAGE = /!\[([^\]\n]*)\]\(\s*(?:<([^>\n]+)>|([^)\n]+?))(?:\s+"[^"\n]*")?\s*\)/g;
const INLINE_CODE = /`[^`\n]*`/g;

/** A local image path in a markdown image: absolute or `~/`, with an image extension. */
const isLocalImagePath = (src: string) =>
  (src.startsWith('/') || src.startsWith('~/')) && !src.startsWith('//') && !/[?#]/.test(src) && CHAT_IMAGE_EXTS.has(path.extname(src).toLowerCase());

/** The local image paths in the text's markdown images, outside fenced and inline code, in order, each once. */
export function chatImagePaths(text: string): string[] {
  const out = new Set<string>();
  forEachImage(text, (src) => {
    out.add(src);
  });
  return [...out];
}

/**
 * Calls `fn` for each markdown image of a local image path outside code, and returns the text with each one replaced
 * by what `fn` returns (a new source, or null to keep it).
 */
function forEachImage(text: string, fn: (src: string) => string | null | void): string {
  if (!text.includes('![')) return text;
  let fence: string | null = null;
  let changed = false;
  const lines = text.split('\n').map((line) => {
    const t = line.trimStart();
    if (fence) {
      if (t.startsWith(fence)) fence = null;
      return line;
    }
    if (t.startsWith('```') || t.startsWith('~~~')) {
      fence = t.slice(0, 3);
      return line;
    }
    if (!line.includes('![')) return line;
    const code = [...line.matchAll(INLINE_CODE)].map((m) => [m.index!, m.index! + m[0].length] as const);
    return line.replace(MARKDOWN_IMAGE, (whole, alt: string, angled: string | undefined, plain: string | undefined, at: number) => {
      if (code.some(([a, b]) => at < b && at + whole.length > a)) return whole;
      const src = (angled ?? plain ?? '').trim();
      if (!isLocalImagePath(src)) return whole;
      const next = fn(src);
      if (!next) return whole;
      changed = true;
      return `![${alt}](${next})`;
    });
  });
  return changed ? lines.join('\n') : text;
}

/** The text with every storable local chat image pointing at its stored copy (see the top of this file). */
export function persistChatImages(text: string, opts: Parameters<typeof storeChatImage>[1] = {}): string {
  return forEachImage(text, (src) => {
    const stored = storeChatImage(src, opts);
    return stored ? chatImageUrl(stored, src) : null;
  });
}

/** `persistChatImages` on a message's text, in place. Returns the message. */
export function withChatMedia<T extends Pick<ChatMessage, 'text'>>(msg: T): T {
  if (msg.text && msg.text.includes('![')) {
    try {
      msg.text = persistChatImages(msg.text);
    } catch (err) {
      // Never lose a message over its pictures.
      console.error('[shephrd] chat images:', (err as Error).message);
    }
  }
  return msg;
}

// ---- Needs-you cards ------------------------------------------------------------------------

/** The local file a same-origin `/api/media?path=` URL names, unless it already carries `from` (it is a stored copy). */
function servedFile(url: string): string | null {
  if (!url.startsWith('/api/media?')) return null;
  const q = new URLSearchParams(url.slice('/api/media?'.length));
  if (q.has('from')) return null;
  return q.get('path');
}

/**
 * The stored copy of a video file a card serves in place (`/api/media?path=<file>` — a worktree recording that dies
 * with the Session), stored under the same roots a chat image may be copied from, indexed in `chat_media` like one.
 * Null when it can't be stored.
 */
function storeCardVideo(raw: string, opts: Parameters<typeof storeChatImage>[1] = {}): string | null {
  const dataDir = opts.dataDir ?? config.dataDir;
  const abs = expandPath(raw, opts.home);
  const real = abs ? realOrNull(abs) : null;
  if (!real || mediaKind(real) !== 'video') return null;
  let st: fs.Stats;
  try {
    st = fs.statSync(real);
  } catch {
    return null;
  }
  if (!st.isFile() || st.size === 0 || st.size > MAX_MEDIA_BYTES) return null;
  const data = realOrNull(dataDir);
  if (data && isInside(real, path.join(data, 'media'))) return real;
  const roots = (opts.roots ?? chatImageRoots(opts.home)).flatMap((r) => realOrNull(r) ?? []);
  if (!roots.some((r) => isInside(real, r))) return null;
  const now = Date.now();
  const mtime = Math.floor(st.mtimeMs);
  const known = findVersion.get(abs, st.size, mtime) as { stored: string } | undefined;
  if (known && fs.existsSync(known.stored)) return known.stored;
  let stored: string;
  try {
    stored = storeMediaFile(real, dataDir);
  } catch {
    return null;
  }
  upsert.run(abs, st.size, mtime, stored, now);
  return stored;
}

/**
 * A card image as a chat image: a local file stored in the media store on first sight, with its original path as
 * `from`. A local video is stored the same way, so it too outlives the Session. Remote URLs, artifact files and copies
 * already in the store are returned as they are; so is a file that can't be stored and was never stored (the apps draw
 * "Image no longer available" when it is gone).
 */
export function persistCardImage(m: AttentionMedia, opts: Parameters<typeof storeChatImage>[1] = {}): AttentionMedia {
  if (m.kind !== 'image' && m.kind !== 'video') return m;
  const file = servedFile(m.url);
  if (!file) return m;
  const stored = m.kind === 'image' ? storeChatImage(file, opts) : storeCardVideo(file, opts);
  return stored && stored !== expandPath(file, opts.home) ? { ...m, url: chatImageUrl(stored, file) } : m;
}

/** `persistCardImage` on each of a card's media. Never fails the card over its pictures. */
export function persistCardMedia(list: readonly AttentionMedia[], opts: Parameters<typeof storeChatImage>[1] = {}): AttentionMedia[] {
  return list.map((m) => {
    try {
      return persistCardImage(m, opts);
    } catch (err) {
      console.error('[shephrd] card image:', (err as Error).message);
      return m;
    }
  });
}

/**
 * A PR body's media item for its card. A repo path (`docs/screens/x.png`) that is a file in the Session's worktree is
 * stored like a chat image, so it still shows after the worktree is removed (and a private repo's raw URL, which needs
 * a token, isn't the fallback); a video there is served in place. Otherwise the raw.githubusercontent URL.
 */
export function cardPrMedia({ repoPath, ...m }: PrMedia, worktree: string | null, opts: Parameters<typeof storeChatImage>[1] = {}): AttentionMedia {
  if (!repoPath || !worktree) return m;
  const local = path.join(worktree, repoPath);
  if (m.kind === 'image') {
    const stored = storeChatImage(local, opts);
    if (stored) return { ...m, url: chatImageUrl(stored, local) };
  }
  const served = servablePath(local, opts.dataDir);
  return served ? { ...m, url: mediaUrl(served) } : m;
}

// ---- Backfill -------------------------------------------------------------------------------

/** Every string inside a parsed JSON value. */
function strings(v: unknown, out: string[] = []): string[] {
  if (typeof v === 'string') out.push(v);
  else if (Array.isArray(v)) for (const x of v) strings(x, out);
  else if (v && typeof v === 'object') for (const x of Object.values(v)) strings(x, out);
  return out;
}

async function* transcriptFiles(dir: string, since: number, depth = 0): AsyncGenerator<string> {
  let entries: fs.Dirent[];
  try {
    entries = await fsp.readdir(dir, { withFileTypes: true });
  } catch {
    return;
  }
  for (const e of entries) {
    const p = path.join(dir, e.name);
    if (e.isDirectory() && depth < 6) yield* transcriptFiles(p, since, depth + 1);
    else if (e.isFile() && e.name.endsWith('.jsonl')) {
      try {
        if ((await fsp.stat(p)).mtimeMs >= since) yield p;
      } catch {
        // Gone since the listing.
      }
    }
  }
}

/** The local image paths a transcript's markdown images name. Reads line by line and parses only lines with `![`. */
async function* transcriptImages(file: string): AsyncGenerator<string> {
  const lines = readline.createInterface({ input: fs.createReadStream(file, 'utf8'), crlfDelay: Infinity });
  try {
    for await (const line of lines) {
      if (!line.includes('![')) continue;
      let parsed: unknown;
      try {
        parsed = JSON.parse(line);
      } catch {
        continue;
      }
      for (const s of strings(parsed)) yield* chatImagePaths(s);
    }
  } finally {
    lines.close();
  }
}

/**
 * Before a Session's scratch folder is deleted (scratch/): store every image on disk its transcripts name. The trackers
 * do this as messages arrive, but not for a message written while the server was down, or in a conversation it never
 * followed (an earlier one in the same pane, a Session closed in herdr). Throws when an image that should be kept
 * couldn't be, so the folder stays.
 */
export async function keepTranscriptImages(files: string[], opts: { dataDir?: string; roots?: string[]; home?: string } = {}): Promise<void> {
  // A path looked up seconds ago may have been written since.
  resetChatMediaMemo();
  const seen = new Set<string>();
  for (const file of files) {
    for await (const src of transcriptImages(file)) {
      if (seen.has(src)) continue;
      seen.add(src);
      if (storeChatImage(src, opts)) continue;
      const image = chatImageSource(src, opts);
      if (image && looksLikeImage(firstBytes(image.real))) throw new Error(`${src} could not be stored`);
    }
  }
}

function firstBytes(file: string): Buffer {
  const fd = fs.openSync(file, 'r');
  try {
    const head = Buffer.alloc(16);
    return head.subarray(0, fs.readSync(fd, head, 0, 16, 0));
  } finally {
    fs.closeSync(fd);
  }
}

export type BackfillResult = { files: number; images: number; stored: number };

/**
 * Stores every image still on disk that a transcript modified in the last `days` names in a markdown image: Claude Code
 * (`~/.claude/projects`) and Codex (`$CODEX_HOME/sessions`) JSONL. Reads line by line and parses only lines with `![`.
 * Writes `<dataDir>/media/.chat-backfill-v1` when done, and does nothing when that marker is there.
 */
export async function backfillChatMedia(opts: { dirs?: string[]; days?: number; dataDir?: string; roots?: string[]; home?: string } = {}): Promise<BackfillResult | null> {
  const dataDir = opts.dataDir ?? config.dataDir;
  const marker = path.join(dataDir, 'media', '.chat-backfill-v1');
  if (fs.existsSync(marker)) return null;
  const home = opts.home ?? os.homedir();
  const dirs = opts.dirs ?? [path.join(home, '.claude', 'projects'), path.join(process.env.CODEX_HOME ?? path.join(home, '.codex'), 'sessions')];
  const since = Date.now() - (opts.days ?? 30) * 86_400_000;
  const result: BackfillResult = { files: 0, images: 0, stored: 0 };
  const seen = new Set<string>();
  for (const dir of dirs) {
    for await (const file of transcriptFiles(dir, since)) {
      result.files++;
      try {
        for await (const src of transcriptImages(file)) {
          const abs = expandPath(src, home);
          if (!abs || seen.has(abs)) continue;
          seen.add(abs);
          result.images++;
          if (storeChatImage(src, { dataDir, roots: opts.roots, home })) result.stored++;
        }
      } catch {
        // Unreadable file: skip it.
      }
      // Let the server breathe between files.
      await new Promise((r) => setImmediate(r));
    }
  }
  fs.mkdirSync(path.dirname(marker), { recursive: true });
  fs.writeFileSync(marker, `${new Date().toISOString()} ${JSON.stringify(result)}\n`);
  return result;
}
